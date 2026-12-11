import { soundTurns, type SpeakerTurn } from './parts';
import { centroid, cosine, type Interval } from './voices';

/**
 * Joins the parts of one voice that speaker detection split apart, and keeps short sounds from becoming speakers (#481).
 *
 * The detection's clustering, set to tell two similar voices apart, also splits one person into many clusters: a
 * two-person meeting came back with dozens of speakers, most holding a "yes" or one word. After it, each cluster's
 * clean speech is embedded again, and clusters that sound alike are joined, most alike first; what is left with very
 * little speech gets no label (speaker 0), as a short sound did before.
 *
 * Measured (12 Dec 2026) with the app's own models on six public AMI test meetings (CC BY 4.0, four people each, 14–39
 * minutes) and a private two-person recording of 69 minutes. Labels per AMI meeting: 25.5 before, 3.8 after; speech
 * under a label that belongs to someone else: 2.1% before and after; speech with no label: 4.1% before, 5.9% after.
 * The private recording: 79 labels before, 2 after. Joining at 0.45 gave 6.1% wrong speech, at 0.40 16.3%.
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
 * needed, so the brief overlaps the detection leaves where one voice gives way to another never block a join.
 * Measured on the same AMI set: wrong and unlabeled speech as without the guard (2.1%, 5.9%), labels 4.0 instead of
 * 3.8 (one meeting kept one person in two labels, as the detection had that person overlap itself for ~20 s). A lower
 * guard splits people more (1 s and 5%: 4.8 labels).
 */
export const OVERLAP_SECONDS = 5;
export const OVERLAP_SHARE = 0.1;

/** One cluster of the speaker detection: its id, seconds of speech, embeddings of its clean samples, and its turns. */
export interface Cluster { id: number; seconds: number; embeddings: readonly (readonly number[])[]; intervals: readonly Interval[] }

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

interface Group { members: number[]; seconds: number; embeddings: (readonly number[])[]; mean: number[]; time: Interval[] }

/** Whether two groups talk over each other enough to be two people. */
export function talkOver(overlap: number, a: number, b: number): boolean {
  return overlap >= OVERLAP_SECONDS && overlap >= OVERLAP_SHARE * Math.min(a, b);
}

/**
 * Which group each cluster joins: cluster id → group, where groups are numbered 1, 2, … in no particular order and 0
 * means no label. A cluster with no embedding has nothing to compare and gets no label; so does a group heard too little.
 */
export function mergeClusters(clusters: readonly Cluster[], options: { join?: number; guard?: boolean } = {}): Map<number, number> {
  const join = options.join ?? JOIN_SIMILAR;
  const groups: (Group | null)[] = [];
  const groupOf = new Map<number, number>();
  for (const c of clusters) {
    const mean = centroid(c.embeddings);
    if (!mean) { groupOf.set(c.id, 0); continue; }
    groups.push({ members: [c.id], seconds: c.seconds, embeddings: [...c.embeddings], mean, time: union(c.intervals) });
  }
  // How alike each pair is, and whether they may join at all; only a new group's own pairs are worked out again.
  const pair = (a: Group, b: Group) => (options.guard !== false && talkOver(overlapOf(a.time, b.time), a.seconds, b.seconds) ? -Infinity : cosine(a.mean, b.mean));
  const alike: number[][] = groups.map((a, i) => groups.map((b, j) => (j < i ? pair(a!, b!) : -Infinity)));
  for (;;) {
    let best = { score: -Infinity, i: -1, j: -1 };
    for (let i = 0; i < groups.length; i++) {
      if (!groups[i]) continue;
      for (let j = 0; j < i; j++) if (groups[j] && alike[i]![j]! > best.score) best = { score: alike[i]![j]!, i, j };
    }
    if (best.score < join) break;
    const [a, b] = [groups[best.j]!, groups[best.i]!];
    const embeddings = [...a.embeddings, ...b.embeddings];
    // The joined group's voice is the mean of all its samples, not of the two means.
    groups[best.j] = { members: [...a.members, ...b.members], seconds: a.seconds + b.seconds, embeddings, mean: centroid(embeddings)!, time: union([...a.time, ...b.time]) };
    groups[best.i] = null;
    for (let k = 0; k < groups.length; k++) {
      if (k === best.j || !groups[k]) continue;
      const score = pair(groups[best.j]!, groups[k]!);
      if (k < best.j) alike[best.j]![k] = score;
      else alike[k]![best.j] = score;
    }
  }
  const all = clusters.reduce((s, c) => s + c.seconds, 0);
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
 * a cluster with no label. Where two clusters of one group overlap, two sounds were heard at once: that stretch is also
 * marked as a sound with no voice, so it is never taken as a clean sample of the voice (voices.ts, `cleanIntervals`).
 */
export function mergedSpeakerTurns(raw: readonly { start: number; end: number; speaker: number }[], groupOf: ReadonlyMap<number, number>, seconds: number): SpeakerTurn[] {
  const sound = soundTurns(raw, seconds);
  const labels = new Map<number, number>();
  const turns: SpeakerTurn[] = sound.map((t) => {
    const group = groupOf.get(t.speaker) ?? 0;
    if (group === 0) return { start: t.start, end: t.end, speaker: 0 };
    if (!labels.has(group)) labels.set(group, labels.size + 1);
    return { start: t.start, end: t.end, speaker: labels.get(group)! };
  });
  const masks: SpeakerTurn[] = [];
  for (let i = 0; i < sound.length; i++) {
    if (turns[i]!.speaker === 0) continue;
    for (let j = i + 1; j < sound.length && sound[j]!.start < sound[i]!.end; j++) {
      if (turns[j]!.speaker !== turns[i]!.speaker || sound[j]!.speaker === sound[i]!.speaker) continue;
      const end = Math.min(sound[i]!.end, sound[j]!.end);
      if (end > sound[j]!.start) masks.push({ start: sound[j]!.start, end, speaker: 0 });
    }
  }
  return [...turns, ...masks].sort((a, b) => a.start - b.start);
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
