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
 * Pure, so the tests check it without models; the worker gives it the embeddings (worker.ts, `mergedTurns`).
 */

/** Two groups whose mean voices are at least this alike (cosine) are one person. Lower joins different people. */
export const JOIN_SIMILAR = 0.55;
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
 * found apart stays apart when either side grows, and two grown groups are checked again before they join.
 * Measured on the AMI set: wrong and unlabeled speech as without the guard, 4.0 labels instead of 3.8 (in one meeting
 * the detection had one person overlap themselves for about 20 s, so they keep two labels). A lower guard splits people
 * more (1 s and 5%: 4.8 labels).
 */
export const OVERLAP_SECONDS = 5;
export const OVERLAP_SHARE = 0.1;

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
export function talkOver(overlap: number, a: number, b: number): boolean {
  return overlap >= OVERLAP_SECONDS && overlap >= OVERLAP_SHARE * Math.min(a, b);
}

/**
 * Which group each cluster joins: cluster id → group, where groups are numbered 1, 2, … in no particular order and 0
 * means no label. A cluster with no embedding has nothing to compare and gets no label; so does a group heard too little.
 * Speech is counted as time (the union of a group's turns), so a stretch two of its clusters share counts once.
 */
export function mergeClusters(clusters: readonly Cluster[], options: { join?: number; guard?: boolean } = {}): Map<number, number> {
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
  // Every pair of clusters is checked at the start; a pair of grown groups when it is the next to join.
  const apart = groups.map(() => new Set<number>());
  const part = (i: number, j: number) => { apart[i]!.add(j); apart[j]!.add(i); };
  const overlapping = (i: number, j: number) => talkOver(overlapOf(groups[i]!.time, groups[j]!.time), groups[i]!.seconds, groups[j]!.seconds);
  if (guard) for (let i = 0; i < n; i++) for (let j = 0; j < i; j++) if (overlapping(i, j)) part(i, j);
  // Means have length 1, so their cosine is their dot product.
  const score = (i: number, j: number) => (apart[i]!.has(j) ? -Infinity : dot(groups[i]!.mean, groups[j]!.mean));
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
    const [a, b] = [groups[j]!, groups[i]!];
    const sum = a.sum.map((x, d) => x + b.sum[d]!);
    const time = union([...a.time, ...b.time]);
    // The joined group's voice is the mean of all its samples, not of the two means.
    groups[j] = { members: [...a.members, ...b.members], sum, mean: normalize(sum) ?? a.mean, time, seconds: lengthOf(time) };
    groups[i] = null;
    for (const k of apart[i]!) if (k !== j) part(j, k);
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
  let number = 0;
  for (const g of groups) {
    if (!g) continue;
    const kept = g.seconds >= least ? ++number : 0;
    for (const id of g.members) groupOf.set(id, kept);
  }
  return groupOf;
}

/**
 * The turns the transcript uses: each cluster under its group, numbered by who speaks first (Speaker 1 first), and 0 for
 * a cluster with no label. Two clusters of one group may overlap: both turns are kept, so the stretch they share is still
 * known as two sounds at once and never taken as a clean sample (voices.ts, `cleanIntervals`).
 */
export function mergedSpeakerTurns(raw: readonly { start: number; end: number; speaker: number }[], groupOf: ReadonlyMap<number, number>, seconds: number): SpeakerTurn[] {
  const labels = new Map<number, number>();
  return soundTurns(raw, seconds).map((t) => {
    const group = groupOf.get(t.speaker) ?? 0;
    if (group === 0) return { ...t, speaker: 0 };
    if (!labels.has(group)) labels.set(group, labels.size + 1);
    return { ...t, speaker: labels.get(group)! };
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
