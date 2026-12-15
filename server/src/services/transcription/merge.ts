import { soundTurns, type SpeakerTurn } from './parts';
import { centroid, normalize, type Interval } from './voices';

/**
 * Joins the parts of one voice that speaker detection split apart, and keeps short sounds from becoming speakers (#481).
 *
 * The detection's clustering, set to tell two similar voices apart, also splits one person into many clusters: a
 * two-person meeting came back with dozens of speakers, most holding a "yes" or one word. After it, each cluster's
 * clean speech is embedded again, and clusters that sound alike are joined, most alike first; what is left with very
 * little speech gets no label (speaker 0), as a short sound did before.
 *
 * Measured (12 Dec 2026) with the app's own models on six public AMI test meetings (CC BY 4.0, four people each, 14–39
 * minutes), scoring the detection's turns (not transcript lines) against the published labels, single-speaker speech
 * only. Labels per meeting: 25.5 before, 4.0 after (one person kept in two labels in one meeting, one meeting down to 2
 * labels); speech under a label whose main person is someone else: 2.1% before and after; speech with no label: 4.1%
 * before, 6.0% after. These are the shipped settings, run through the worker. The constants were chosen with the
 * measurement script's samples, which trim 0.25 s off each edge where `cleanIntervals` trims 0.2 s; without the overlap
 * guard that gave 3.8 labels, 2.1% and 5.9%. Joining at 0.45 gave 6.1% wrong speech, at 0.40 16.3%. A private
 * two-person recording was also checked, before the overlap guard, and came down to two labels.
 *
 * Measured again (12 Dec 2026) with 30 public VoxConverse recordings (CC BY 4.0, two or three people, 26 s – 17 min)
 * added. This time a replay, not a run through the worker: the detection's turns and the embeddings `refinedTurns` asks
 * for were saved once per recording, then the joining was run on them with each setting (the AMI numbers above came out
 * the same). With `DUPLICATE_SIMILAR`: AMI 3.8 labels (the one meeting with a person in two labels has them once), 2.1%
 * wrong, 6.0% unlabeled; VoxConverse 1.9 labels for 2.4 people, 17 of 30 exact, none over, 6.5% wrong, 4.0% unlabeled,
 * as without it. The expected count changed nothing on either set (see `EXPECTED_JOIN`). VoxConverse's wrong speech and missing labels come from the detection itself (without any joining it also
 * has one label for those recordings); a higher join barely changed it (0.65: 6.1%, and one recording over), so it
 * stays 0.55.
 *
 * Measured again (15 Dec 2026) for the speaker model of Dec 2026 (3D-Speaker CAM++ zh_en, `SAME_SPEAKER` 0.85), on
 * the code as it ships (#554, #555, #560, #561 included), by the same replay. Speech under the wrong person, AMI /
 * VoxConverse: the earlier model with these settings 1.67% / 4.83%; the new model with join 0.55 1.75% / 3.51%, 0.60
 * 1.76% / 3.35%, 0.65 1.73% / 2.16% (19 of 30 exact), 0.70 1.73% / 2.15%. So 0.65, where VoxConverse levels off; AMI
 * stays within one meeting's noise of the earlier model. `DUPLICATE_SIMILAR` 0.80, 0.85 and 0.90 gave the same numbers.
 *
 * Pure, so the tests check it without models; the worker gives it the embeddings (worker.ts, `mergedTurns`).
 */

/** Two groups whose mean voices are at least this alike (cosine) are one person. Lower joins different people. */
export const JOIN_SIMILAR = 0.65;
/** A group heard for less than this after joining is a sound or a few words: it gets no label. */
export const LEAST_GROUP_SECONDS = 20;
/**
 * In a short recording, a group with this share of all speech keeps its label even under `LEAST_GROUP_SECONDS`
 * (a two-minute call has no 20 seconds per person to spare). Not measured: the meetings measured were all longer.
 */
export const LEAST_GROUP_SHARE = 0.1;
/** Clean samples embedded per cluster, the longest first (as measured). */
export const MERGE_SAMPLES = 30;
/** Clean samples embedded per recording at most, shared fairly when a recording has very many clusters. */
export const MERGE_SAMPLES_TOTAL = 1200;
/**
 * Two groups that talk at the same time are two people, however alike they sound: they are never joined when they
 * overlap for at least `OVERLAP_SECONDS` and for at least `OVERLAP_SHARE` of the smaller group's speech. Both are
 * needed, so the brief overlaps the detection leaves where one voice gives way to another never block a join. A pair
 * found apart stays apart when either side grows; a group is checked against all others each time it grows, and two
 * grown groups again before they join.
 * Measured on the AMI set: wrong and unlabeled speech as without the guard, 4.0 labels instead of 3.8 (in one meeting
 * the detection had one person overlap themselves for about 20 s, so they kept two labels until `DUPLICATE_SIMILAR`).
 * A lower guard splits people more (1 s and 5%: 4.8 labels). Looser guards (10 s and 20%, 20 s and 30%) changed nothing
 * on AMI or VoxConverse beyond that one meeting, so the guard stays and only duplicates pass it.
 */
export const OVERLAP_SECONDS = 5;
export const OVERLAP_SHARE = 0.1;
/**
 * Two groups that talk over each other but sound at least this alike are one voice the detection heard twice over the
 * same stretch (its segmentation gives one person two local speakers): the guard lets them join. Measured on the AMI
 * and VoxConverse sets: of the pairs of detected voices with 20 s or more and one main person, different people were at
 * most 0.59 alike (139 pairs), the same person 0.85 or more in 14 of 37; the self-overlap above was 0.92. Any bound from
 * 0.7 to 0.9 gave the same results; 0.85 keeps a wide margin above different people, since rooms with a speakerphone,
 * reverb or a heavy codec (not in the measured sets) bring voices closer. Each such join is logged by the job.
 */
export const DUPLICATE_SIMILAR = 0.85;
/**
 * With `expected` people known, more than `expected` + 1 labels left after joining: the smallest, if it is a fragment
 * (under `EXPECTED_SMALL_SECONDS`), joins the remaining group it sounds most like when at least this alike (and not
 * across the guard), else keeps its label and the next smallest fragment is tried. The number of speakers is never
 * forced: one person nobody listed still gets a label, and so does anyone with real speech; only a second unlisted
 * fragment that sounds like someone may be joined into them. On both sets, with the true count or one more, no
 * recording had more than one label too many, so nothing changed. Forced to join (a count one below the truth on AMI:
 * one join, a 24 s fragment at 0.50, right). Everything left after joining is under 0.55, where some different people
 * are too, so the bound is no proof on its own: the count with one to spare and the fragment limit keep it careful.
 *
 * For the speaker model of Dec 2026 it is 0.55: at 0.50, with the true count known, one AMI meeting (EN2002b, one
 * person in two labels) joined two different people and its wrong speech rose from 4.4% to 6.0% (AMI 1.96% instead of
 * 1.73%); at 0.55 and 0.60 nothing joined wrongly, with the true count, one more or one less. VoxConverse was the same
 * at every value (2.16%); with a count one too low, 0.50 found one more recording's count (20 of 30 instead of 19).
 */
export const EXPECTED_JOIN = 0.55;
/**
 * Only a group heard less than this is joined for the expected count: two people with real speech are never joined
 * below `JOIN_SIMILAR`, even when the count is too low (a participant list holds the audience of a prep task, or only
 * the guests). Measured with a count two or three below the truth on AMI: without this limit wrong speech went from
 * 2.1% to 3.5% (a 169 s group joined into someone else at 0.50); with it at 30, 60 or 120 s, 2.1% and one right join.
 */
export const EXPECTED_SMALL_SECONDS = 60;

/** One cluster of the speaker detection: its id, the embeddings of its clean samples, and its turns. */
export interface Cluster { id: number; embeddings: readonly (readonly number[])[]; intervals: readonly Interval[] }

/** Sorted, non-overlapping stretches covering the same time as `intervals`. */
function union(intervals: readonly Interval[]): Interval[] {
  const out: Interval[] = [];
  for (const i of [...intervals].sort((a, b) => a.start - b.start)) {
    const last = out[out.length - 1];
    if (last && i.start <= last.end) last.end = Math.max(last.end, i.end);
    else out.push({ start: i.start, end: i.end });
  }
  return out;
}

/** Seconds two unions (from `union`) have in common. */
function overlapOf(a: readonly Interval[], b: readonly Interval[]): number {
  let total = 0;
  for (let i = 0, j = 0; i < a.length && j < b.length;) {
    total += Math.max(0, Math.min(a[i]!.end, b[j]!.end) - Math.max(a[i]!.start, b[j]!.start));
    if (a[i]!.end < b[j]!.end) i++;
    else j++;
  }
  return total;
}

interface Group { members: number[]; /** Sum of its samples scaled to length 1: its voice is this direction. */ sum: number[]; mean: number[]; time: Interval[]; seconds: number }

function dot(a: readonly number[], b: readonly number[]): number {
  if (a.length !== b.length) return -Infinity;
  let s = 0;
  for (let d = 0; d < a.length; d++) s += a[d]! * b[d]!;
  return s;
}

const lengthOf = (intervals: readonly Interval[]) => intervals.reduce((s, i) => s + i.end - i.start, 0);

/** Whether two groups talk over each other enough to be two people. */
export function talkOver(overlap: number, a: number, b: number, settings: Pick<MergeSettings, 'overlapSeconds' | 'overlapShare'> = {}): boolean {
  return overlap >= (settings.overlapSeconds ?? OVERLAP_SECONDS) && overlap >= (settings.overlapShare ?? OVERLAP_SHARE) * Math.min(a, b);
}

/**
 * Whether two groups that talk over each other are still one voice heard twice: they sound this alike. See
 * `DUPLICATE_SIMILAR`.
 */
export function heardTwice(similarity: number, settings: Pick<MergeSettings, 'duplicate'> = {}): boolean {
  return similarity >= (settings.duplicate ?? DUPLICATE_SIMILAR);
}

/** Settings of `mergeClusters`; each defaults to the constant above it. Only measurements and tests change them. */
export interface MergeSettings {
  join?: number;
  guard?: boolean;
  overlapSeconds?: number;
  overlapShare?: number;
  duplicate?: number;
  /** How many people the meeting expected (see `EXPECTED_JOIN`); none when unknown. */
  expected?: number;
  expectedJoin?: number;
  expectedSmall?: number;
  /** Told of each join the guard let through because the two sound the same (`heardTwice`), for the job's log. */
  onHeardTwice?: (similarity: number, overlapSeconds: number) => void;
}

/**
 * Which group each cluster joins: cluster id → group, where groups are numbered 1, 2, … in no particular order and 0
 * means no label. A cluster with no embedding has nothing to compare and gets no label; so does a group heard too little.
 * Speech is counted as time (the union of a group's turns), so a stretch two of its clusters share counts once.
 */
export function mergeClusters(clusters: readonly Cluster[], options: MergeSettings = {}): Map<number, number> {
  return groupClusters(clusters, options).groupOf;
}

/**
 * `mergeClusters`, and which clusters joined their group only for the expected count (`EXPECTED_JOIN`): they sound only
 * somewhat like it, so their speech keeps the label in the transcript but is never a sample of that voice.
 */
export function groupClusters(clusters: readonly Cluster[], options: MergeSettings = {}): { groupOf: Map<number, number>; byCount: Set<number> } {
  const byCount = new Set<number>();
  const join = options.join ?? JOIN_SIMILAR;
  const groups: (Group | null)[] = [];
  const groupOf = new Map<number, number>();
  for (const c of clusters) {
    const mean = centroid(c.embeddings);
    if (!mean) { groupOf.set(c.id, 0); continue; }
    const units = c.embeddings.map(normalize).filter((u): u is number[] => u !== null);
    const time = union(c.intervals);
    groups.push({ members: [c.id], sum: mean.map((_, d) => units.reduce((s, u) => s + u[d]!, 0)), mean, time, seconds: lengthOf(time) });
  }
  const n = groups.length;
  const guard = options.guard !== false;
  // Pairs found to talk over each other stay apart for good: a group that grows still holds the two people it had.
  // Every pair of clusters is checked at the start, a group against all others each time it grows (`joinInto`), and a
  // pair of grown groups when it is the next to join.
  const apart = groups.map(() => new Set<number>());
  const part = (i: number, j: number) => { apart[i]!.add(j); apart[j]!.add(i); };
  const overlapping = (i: number, j: number) => talkOver(overlapOf(groups[i]!.time, groups[j]!.time), groups[i]!.seconds, groups[j]!.seconds, options)
    && !heardTwice(dot(groups[i]!.mean, groups[j]!.mean), options);
  if (guard) for (let i = 0; i < n; i++) for (let j = 0; j < i; j++) if (overlapping(i, j)) part(i, j);
  // Means have length 1, so their cosine is their dot product.
  const score = (i: number, j: number) => (apart[i]!.has(j) ? -Infinity : dot(groups[i]!.mean, groups[j]!.mean));
  /** Group i joins group j (j < i): its members, samples and time; i is gone, j holds both. */
  const joinInto = (j: number, i: number) => {
    const [a, b] = [groups[j]!, groups[i]!];
    if (guard && options.onHeardTwice) {
      const overlap = overlapOf(a.time, b.time);
      if (talkOver(overlap, a.seconds, b.seconds, options)) options.onHeardTwice(dot(a.mean, b.mean), overlap);
    }
    const sum = a.sum.map((x, d) => x + b.sum[d]!);
    const time = union([...a.time, ...b.time]);
    // The joined group's voice is the mean of all its samples, not of the two means.
    groups[j] = { members: [...a.members, ...b.members], sum, mean: normalize(sum) ?? a.mean, time, seconds: lengthOf(time) };
    groups[i] = null;
    for (const k of apart[i]!) if (k !== j) part(j, k);
    // The grown group may now talk over a group neither part did enough alone: apart for good, before anything else
    // joins either and the overlap becomes too small a share to see.
    if (guard) for (let k = 0; k < n; k++) if (k !== j && groups[k] && !apart[j]!.has(k) && overlapping(j, k)) part(j, k);
  };
  // alike[i][j] for j < i, and each row's best, so a join costs about one pass over the rows, not over every pair.
  const alike: number[][] = groups.map((_, i) => groups.map((__, j) => (j < i ? score(i, j) : -Infinity)));
  const best = new Array<number>(n).fill(-1);
  const rowBest = (i: number) => {
    best[i] = -1;
    for (let j = 0; j < i; j++) if (groups[j] && (best[i] === -1 || alike[i]![j]! > alike[i]![best[i]!]!)) best[i] = j;
  };
  const bestOf = (i: number) => (best[i]! >= 0 ? alike[i]![best[i]!]! : -Infinity);
  for (let i = 0; i < n; i++) rowBest(i);
  for (;;) {
    let top = -1;
    for (let i = 0; i < n; i++) if (groups[i] && (top === -1 || bestOf(i) > bestOf(top))) top = i;
    if (top === -1 || bestOf(top) < join) break;
    const [i, j] = [top, best[top]!];
    if (guard && overlapping(i, j)) {
      part(i, j);
      alike[i]![j] = -Infinity;
      rowBest(i);
      continue;
    }
    joinInto(j, i);
    for (let k = 0; k < j; k++) if (groups[k]) alike[j]![k] = score(j, k);
    rowBest(j);
    for (let k = j + 1; k < n; k++) {
      if (!groups[k]) continue;
      const before = best[k] === j ? alike[k]![j]! : null;
      alike[k]![j] = score(k, j);
      // A row whose best is gone, or got worse, is looked at again; otherwise the joined group may now be its best.
      if (best[k] === i || (before !== null && alike[k]![j]! < before)) rowBest(k);
      else if (alike[k]![j]! > bestOf(k)) best[k] = j;
    }
  }
  const all = lengthOf(union(clusters.flatMap((c) => c.intervals)));
  const least = Math.min(LEAST_GROUP_SECONDS, LEAST_GROUP_SHARE * all);
  // More labels than the people expected and one more: the smallest joins the remaining group it sounds most like, when
  // that is alike enough and they do not talk over each other; one that has none such keeps its label.
  const expected = options.expected;
  if (expected !== undefined && Number.isInteger(expected) && expected > 0) {
    const lower = options.expectedJoin ?? EXPECTED_JOIN;
    const smallest = options.expectedSmall ?? EXPECTED_SMALL_SECONDS;
    const kept = new Set<number>();
    for (;;) {
      const labelled = groups.flatMap((g, i) => (g && g.seconds >= least ? [i] : []));
      if (labelled.length <= expected + 1) break;
      const small = labelled.filter((i) => !kept.has(i)).sort((a, b) => groups[a]!.seconds - groups[b]!.seconds)[0];
      // Only fragments: two people with real speech are never joined below the join, however few were expected.
      if (small === undefined || groups[small]!.seconds >= smallest) break;
      let to = -1;
      let top = -Infinity;
      for (const k of labelled) {
        if (k === small || apart[small]!.has(k) || (guard && overlapping(small, k))) continue;
        const s = dot(groups[small]!.mean, groups[k]!.mean);
        if (s > top) { top = s; to = k; }
      }
      if (to === -1 || top < lower) { kept.add(small); continue; }
      for (const id of groups[small]!.members) byCount.add(id);
      const [j, i] = to < small ? [to, small] : [small, to];
      // The joined group sounds different now: it is looked at again, as any group not yet kept.
      joinInto(j, i);
    }
  }
  let number = 0;
  for (const g of groups) {
    if (!g) continue;
    const kept = g.seconds >= least ? ++number : 0;
    for (const id of g.members) groupOf.set(id, kept);
  }
  return { groupOf, byCount };
}

/**
 * The turns the transcript uses: each cluster under its group, numbered by who speaks first (Speaker 1 first), and 0 for
 * a cluster with no label. Two clusters of one group may overlap: both turns are kept, so the stretch they share is still
 * known as two sounds at once and never taken as a clean sample (voices.ts, `cleanIntervals`). A cluster in `byCount`
 * (joined only for the expected count) is marked `unsure`: its turns keep the label but give no sample of the voice.
 */
export function mergedSpeakerTurns(raw: readonly { start: number; end: number; speaker: number }[], groupOf: ReadonlyMap<number, number>, seconds: number, byCount: ReadonlySet<number> = new Set()): SpeakerTurn[] {
  const labels = new Map<number, number>();
  return soundTurns(raw, seconds).map((t) => {
    const group = groupOf.get(t.speaker) ?? 0;
    if (group === 0) return { ...t, speaker: 0 };
    if (!labels.has(group)) labels.set(group, labels.size + 1);
    return { ...t, speaker: labels.get(group)!, ...(byCount.has(t.speaker) ? { unsure: true as const } : {}) };
  });
}

/**
 * How many samples each cluster may embed, given how many it has: at most `each`, and at most `total` in all, shared so
 * that clusters with few samples keep them all and the rest is split evenly among the others.
 */
export function shareSamples(counts: readonly number[], each = MERGE_SAMPLES, total = MERGE_SAMPLES_TOTAL): number[] {
  const out = counts.map((c) => Math.min(c, each));
  let left = total;
  const order = out.map((c, i) => i).sort((a, b) => out[a]! - out[b]!);
  order.forEach((i, n) => {
    const fair = Math.floor(left / (order.length - n));
    out[i] = Math.min(out[i]!, fair);
    left -= out[i]!;
  });
  return out;
}
