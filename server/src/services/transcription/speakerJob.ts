import type { HeardVoiceReply } from './protocol';
import { soundTurns, speakerTurns, type SpeakerTurn } from './parts';
import { centroid, cleanIntervals, compact, secondsOf, type Interval } from './voices';
import { groupClusters, MERGE_SAMPLES, mergedSpeakerTurns, shareSamples, type Cluster, type MergeSettings } from './merge';

/**
 * What a speakers job does after the detection, without the models: the worker gives it the detection's turns and a
 * way to embed a stretch of the recording, so the tests can run it with fakes.
 */

/** One embedding of a stretch of the recording; null when the model can tell nothing from it. */
export type Embed = (interval: Interval) => number[] | null;

/** The same, each stretch embedded once however often it is asked for (joining and suggestions share stretches). */
export function cachedEmbed(embed: Embed): Embed {
  const known = new Map<string, number[] | null>();
  return (i) => {
    const key = `${i.start}-${i.end}`;
    if (!known.has(key)) known.set(key, embed(i));
    return known.get(key)!;
  };
}

/**
 * The detection's clusters joined where they are one voice, and short sounds left without a label (see merge.ts):
 * each cluster's clean stretches are embedded with the same model, then grouped and numbered by who speaks first.
 * Null when there is nothing to judge by (no clean stretch anywhere); throws when the model told nothing from any.
 */
export function refinedTurns(raw: readonly { start: number; end: number; speaker: number }[], seconds: number, embed: Embed, onPart: (part: number) => void = () => {}, settings: MergeSettings = {}): SpeakerTurn[] | null {
  const sound = soundTurns(raw, seconds);
  // Internal numbers from 1: the detection's cluster 0 is a voice like any other, not "no label".
  const ids = [...new Set(sound.map((t) => t.speaker))];
  const own = sound.map((t) => ({ ...t, speaker: ids.indexOf(t.speaker) + 1 }));
  const all = ids.map((_, n) => cleanIntervals(own, n + 1, { samples: MERGE_SAMPLES, seconds: Infinity }));
  const allowed = shareSamples(all.map((pieces) => pieces.length));
  // The longest stretches first, as `cleanIntervals` picks them, when a cluster may embed fewer than it has.
  const pieces = all.map((p, n) => (p.length > allowed[n]! ? cleanIntervals(own, n + 1, { samples: allowed[n]!, seconds: Infinity }) : p));
  const total = pieces.reduce((s, p) => s + p.length, 0);
  if (total === 0) return null;
  let done = 0;
  const clusters: Cluster[] = ids.map((id, n) => ({
    id,
    embeddings: pieces[n]!.flatMap((i) => {
      const e = embed(i);
      onPart(++done / total);
      return e ? [e] : [];
    }),
    intervals: own.filter((t) => t.speaker === n + 1),
  }));
  if (clusters.every((c) => c.embeddings.length === 0)) throw new Error(`no embedding from any of ${total} clean stretches`);
  const { groupOf, byCount } = groupClusters(clusters, settings);
  return mergedSpeakerTurns(raw, groupOf, seconds, byCount);
}

/**
 * Each voice's mean embedding over its clean speech, on the turns as the transcript numbers them (after joining), so
 * suggestions match the labels shown. They leave the worker only as numbers, never as audio.
 */
export function voicesOf(embed: Embed, turns: readonly SpeakerTurn[]): HeardVoiceReply[] {
  const voices: HeardVoiceReply[] = [];
  for (const speaker of new Set(turns.map((t) => t.speaker).filter((v) => v > 0))) {
    const intervals = cleanIntervals(turns, speaker);
    const embeddings = intervals.map((i) => embed(i));
    const used = intervals.filter((_, n) => embeddings[n]);
    const mean = centroid(embeddings.filter((e): e is number[] => e !== null));
    const each = intervals.flatMap((i, n) => (embeddings[n] ? [{ seconds: Math.round((i.end - i.start) * 1000) / 1000, embedding: compact(embeddings[n]!) }] : []));
    if (mean) voices.push({ speaker, centroid: compact(mean), seconds: secondsOf(used), samples: each });
  }
  return voices;
}

/**
 * How many people a meeting expected, for the speakers job's `expected`: each person listed once (the same stakeholder,
 * or the same name written either way), plus the one recording it, who is rarely listed; `me` is that person. Undefined
 * when nobody is listed: then the number is unknown, not one. Also undefined when a group (`GRP-`) is listed: how many
 * people it brought is unknown, and too low a count is the risky side. Too high is harmless (the bound only gets looser):
 * someone listed once by reference and once by name only, or the one recording listed by name, counts twice; leave it
 * so rather than risk counting too few. Only the count leaves the dashboard, never who.
 */
export function expectedSpeakers(people: readonly { ref?: string | null; name?: string }[]): number | undefined {
  const others = new Set<string>();
  for (const p of people) {
    if (p.ref === 'me') continue;
    if (p.ref?.startsWith('GRP-')) return undefined;
    const key = p.ref ? `ref:${p.ref}` : p.name?.trim().replace(/\s+/g, ' ').toLowerCase();
    if (key) others.add(key);
  }
  return others.size ? others.size + 1 : undefined;
}

/** The log line for a join of one voice heard twice. */
export const heardTwiceNote = (similarity: number, overlap: number) => `Joining speakers: one voice heard twice (similarity ${similarity.toFixed(2)}, overlap ${overlap.toFixed(1)} s)`;

/**
 * A speakers job's result. Joining and suggestions are only a help: when joining fails, or has nothing to judge by,
 * the speakers are as the detection found them; when suggestions fail, the speakers are still told apart.
 */
export function speakersOf(raw: readonly { start: number; end: number; speaker: number }[], seconds: number, embed: Embed, options: {
  identify?: boolean; expected?: number; onPart?: (part: number) => void; log?: (message: string) => void;
  /** Each join of one voice heard twice (see merge.ts, `heardTwice`): its numbers only, for the dashboard's log. */
  onHeardTwice?: (similarity: number, overlapSeconds: number) => void;
} = {}): { turns: SpeakerTurn[]; voices?: HeardVoiceReply[] } {
  const log = options.log ?? (() => {});
  const cached = cachedEmbed(embed);
  let turns: SpeakerTurn[] | null = null;
  try {
    turns = refinedTurns(raw, seconds, cached, options.onPart, {
      ...(options.expected ? { expected: options.expected } : {}),
      onHeardTwice: options.onHeardTwice ?? ((similarity, overlap) => log(heardTwiceNote(similarity, overlap))),
    });
    if (!turns) log('Joining speakers: no clean speech to compare, kept as detected');
  } catch (err) {
    log(`Joining speakers: ${(err as Error).message}`);
  }
  turns ??= speakerTurns(raw, seconds);
  if (!options.identify) return { turns };
  try {
    return { turns, voices: voicesOf(cached, turns) };
  } catch (err) {
    log(`Voices: ${(err as Error).message}`);
    return { turns };
  }
}
