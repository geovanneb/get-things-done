import test from 'node:test';
import assert from 'node:assert/strict';
import { JOIN_SIMILAR, LEAST_GROUP_SECONDS, MERGE_SAMPLES, mergeClusters, mergedSpeakerTurns, shareSamples, talkOver, type Cluster } from '../src/services/transcription/merge';
import { speakerTurns, speakerOf } from '../src/services/transcription/parts';
import { cleanIntervals } from '../src/services/transcription/voices';

// Fictional voices: a direction per person, and samples of it with a little noise, as an embedding model gives them.
const DIM = 64;
function voice(n: number): number[] {
  return Array.from({ length: DIM }, (_, i) => (i === n ? 1 : 0));
}
let seed = 7;
const noise = () => { seed = (seed * 16807) % 2147483647; return (seed / 2147483647 - 0.5) * 0.2; };
const samplesOf = (v: number[], count = 5) => Array.from({ length: count }, () => v.map((x) => x + noise()));
/** A vector whose cosine with `voice(0)` is exactly `c`. */
const at = (c: number) => Array.from({ length: DIM }, (_, i) => (i === 0 ? c : i === 1 ? Math.sqrt(1 - c * c) : 0));

/** A cluster speaking in the given stretches, with these embeddings. */
function cluster(id: number, stretches: [number, number][], embeddings: number[][]): Cluster {
  const intervals = stretches.map(([start, end]) => ({ start, end }));
  return { id, seconds: intervals.reduce((s, i) => s + i.end - i.start, 0), embeddings, intervals };
}
const groups = (map: Map<number, number>) => new Set([...map.values()].filter((g) => g > 0)).size;

test('fragments of one voice are joined, and different voices stay apart', () => {
  const map = mergeClusters([
    cluster(0, [[0, 30]], samplesOf(voice(0))),
    cluster(1, [[30, 60]], samplesOf(voice(1))),
    cluster(2, [[60, 90]], samplesOf(voice(0))),
    cluster(3, [[90, 120]], samplesOf(voice(1))),
  ]);
  assert.equal(map.get(0), map.get(2), 'two parts of the first voice are one');
  assert.equal(map.get(1), map.get(3));
  assert.notEqual(map.get(0), map.get(1), 'two voices stay two');
  assert.equal(groups(map), 2);
});

test('two groups that talk over each other are never joined, however alike they sound', () => {
  // Alike, and speaking at the same time for 10 of their 30 seconds: two people.
  const over = mergeClusters([cluster(1, [[0, 30]], samplesOf(voice(0))), cluster(2, [[20, 50]], samplesOf(voice(0)))]);
  assert.notEqual(over.get(1), over.get(2));
  assert.ok(over.get(1)! > 0 && over.get(2)! > 0, 'both keep a label');
  // Without the guard they would be joined: it is the overlap that keeps them apart.
  const unguarded = mergeClusters([cluster(1, [[0, 30]], samplesOf(voice(0))), cluster(2, [[20, 50]], samplesOf(voice(0)))], { guard: false });
  assert.equal(unguarded.get(1), unguarded.get(2));
  // The brief overlap where one voice gives way to the next does not count.
  const brief = mergeClusters([cluster(1, [[0, 30]], samplesOf(voice(0))), cluster(2, [[29, 59]], samplesOf(voice(0)))]);
  assert.equal(brief.get(1), brief.get(2));
  // A joined group is checked as a whole: 3 talks over 1 and over 2 for 3 seconds each, too little alone, but 6 seconds
  // over the group they make once joined (1 and 2 are more alike, so they join first).
  const third = mergeClusters([
    cluster(1, [[0, 30]], samplesOf(voice(0))),
    cluster(2, [[40, 70]], samplesOf(voice(0))),
    cluster(3, [[27, 33], [67, 73]], samplesOf(at(0.8))),
  ]);
  assert.equal(third.get(1), third.get(2));
  assert.notEqual(third.get(3), third.get(1));
  assert.equal(groups(mergeClusters([cluster(1, [[0, 30]], samplesOf(voice(0))), cluster(3, [[27, 33]], samplesOf(at(0.8)))])), 1, 'one of them alone would join');
  assert.equal(talkOver(5, 100, 100), false, 'five seconds of a hundred is not talking over each other');
  assert.equal(talkOver(5, 20, 100), true);
  assert.equal(talkOver(3, 10, 10), false, 'nor is less than five seconds');
});

test('short sounds get no label, unless they sound like someone who has one', () => {
  const map = mergeClusters([
    cluster(1, [[0, 300]], samplesOf(voice(0))),
    cluster(2, [[300, 600]], samplesOf(voice(1))),
    cluster(3, [[600, 604]], samplesOf(voice(2), 1)), // a "yes" of nobody known
    cluster(4, [[604, 612]], samplesOf(voice(1), 2)), // a short remark of the second voice
    cluster(5, [[612, 618]], samplesOf(voice(3), 1)),
    cluster(6, [[618, 625]], samplesOf(voice(3), 1)), // with 5: still only 13 seconds
  ]);
  assert.equal(map.get(3), 0);
  assert.equal(map.get(4), map.get(2), 'joined to the voice it sounds like');
  assert.equal(map.get(5), 0, 'joined, but still too little to name');
  assert.equal(map.get(6), 0);
  assert.equal(groups(map), 2);
});

test('a cluster with nothing to compare gets no label, also a long one, and the cluster numbered 0 is a voice', () => {
  const map = mergeClusters([
    cluster(0, [[0, 120]], samplesOf(voice(0))),
    cluster(1, [[120, 240]], []),
  ]);
  assert.ok(map.get(0)! > 0, "the detection's cluster 0 is a voice like any other");
  assert.equal(map.get(1), 0, 'no clean speech: nothing says whose it is');
});

test('a third person with enough speech keeps a label of their own', () => {
  const map = mergeClusters([
    cluster(1, [[0, 600]], samplesOf(voice(0))),
    cluster(2, [[600, 1200]], samplesOf(voice(1))),
    cluster(3, [[1200, 1230]], samplesOf(voice(2), 3)), // a guest who spoke for 30 seconds
    cluster(4, [[1230, 1800]], samplesOf(voice(0))),
  ]);
  assert.equal(groups(map), 3);
  assert.ok(map.get(3)! > 0);
  assert.notEqual(map.get(3), map.get(1));
  assert.notEqual(map.get(3), map.get(2));
});

test('two groups join at the threshold, not below it, and a joined group compares with all its samples', () => {
  const pair = (c: number) => mergeClusters([cluster(1, [[0, 30]], [voice(0)]), cluster(2, [[30, 60]], [at(c)])]);
  assert.equal(groups(pair(JOIN_SIMILAR + 0.001)), 1);
  assert.equal(groups(pair(JOIN_SIMILAR - 0.001)), 2);
  assert.equal(groups(mergeClusters([cluster(1, [[0, 30]], [voice(0)]), cluster(2, [[30, 60]], [at(0.5)])], { join: 0.45 })), 1, 'the threshold can be set');
  // 1 and 2 are alike (0.9). Joined, their voice is the mean of all three samples, which is closer to 3 than either alone.
  const a = at(0.9);
  const b = Array.from({ length: DIM }, (_, i) => (i === 0 ? 0.3 : i === 2 ? Math.sqrt(1 - 0.09) : 0));
  const map = mergeClusters([cluster(1, [[0, 30]], [voice(0), voice(0)]), cluster(2, [[30, 60]], [a]), cluster(3, [[60, 90]], [b])]);
  assert.equal(map.get(1), map.get(2));
  assert.notEqual(map.get(3), map.get(1), 'still too far from the joined voice');
});

test('a short recording keeps its voices: the least speech is a share of all of it', () => {
  // A one-minute call: 8 and 6 seconds are enough there.
  const map = mergeClusters([cluster(1, [[0, 8]], samplesOf(voice(0), 2)), cluster(2, [[8, 14]], samplesOf(voice(1), 2)), cluster(3, [[14, 15]], samplesOf(voice(2), 1))]);
  assert.ok(map.get(1)! > 0 && map.get(2)! > 0);
  assert.equal(map.get(3), 0, 'a second of a sound still gets none');
  assert.equal(LEAST_GROUP_SECONDS, 20);
});

test('joined turns are numbered by who speaks first, and the detection\'s cluster 0 is not "no label"', () => {
  // Detection: voice A as clusters 5 and 0, voice B as 3, and three short sounds of nobody, 3 seconds together.
  const raw = [
    { start: 0, end: 1, speaker: 7 },
    { start: 1, end: 20, speaker: 3 },
    { start: 20, end: 21, speaker: 8 },
    { start: 21, end: 40, speaker: 5 },
    { start: 40, end: 41, speaker: 9 },
    { start: 41, end: 60, speaker: 0 },
  ];
  const map = new Map([[3, 2], [5, 1], [0, 1], [7, 0], [8, 0], [9, 0]]);
  const turns = mergedSpeakerTurns(raw, map, 60);
  assert.deepEqual(turns.map((t) => t.speaker), [0, 1, 0, 2, 0, 2], 'B speaks first, so it is Speaker 1; A is Speaker 2 in both its clusters');
  assert.equal(speakerOf(0, 1, turns), undefined, 'three seconds of sounds together are still no speaker');
  // As the detection found them, each cluster is a speaker of its own: three labels for two voices.
  assert.deepEqual(new Set(speakerTurns(raw, 60).map((t) => t.speaker)), new Set([0, 1, 2, 3]));
});

test('where two clusters of one voice overlap, that stretch is never a clean sample of the voice', () => {
  const raw = [{ start: 0, end: 12, speaker: 1 }, { start: 10, end: 22, speaker: 2 }];
  const turns = mergedSpeakerTurns(raw, new Map([[1, 1], [2, 1]]), 30);
  assert.ok(turns.some((t) => t.speaker === 0 && t.start === 10 && t.end === 12), 'the two sounds at once are marked');
  for (const i of cleanIntervals(turns, 1)) assert.ok(i.end <= 10 || i.start >= 12, `${i.start}-${i.end} is one sound alone`);
  assert.equal(speakerOf(0, 22, turns), 1, 'the transcript still gives the part its voice');
});

test('the detection split a two-person meeting into many clusters: joined, it has two speakers', () => {
  // Two people taking turns, the detection finding a new cluster now and then for each, and a few short sounds.
  const raw: { start: number; end: number; speaker: number }[] = [];
  const embeddings = new Map<number, number[][]>();
  let t = 0;
  for (let n = 0; n < 24; n++) {
    const person = n % 2;
    const id = n % 12; // twelve clusters, six per person
    raw.push({ start: t, end: t + 25, speaker: id });
    embeddings.set(id, [...(embeddings.get(id) ?? []), ...samplesOf(voice(person), 2)]);
    t += 25;
    raw.push({ start: t, end: t + 0.8, speaker: 100 + n }); // a backchannel
    t += 1;
  }
  const ids = [...new Set(raw.map((r) => r.speaker))];
  const clusters = ids.map((id) => cluster(id, raw.filter((r) => r.speaker === id).map((r) => [r.start, r.end] as [number, number]), embeddings.get(id) ?? []));
  const turns = mergedSpeakerTurns(raw, mergeClusters(clusters), t);
  assert.deepEqual([...new Set(turns.map((x) => x.speaker))].sort(), [0, 1, 2]);
  assert.ok(new Set(speakerTurns(raw, t).map((x) => x.speaker)).size > 10, 'as the detection found it, a dozen labels');
});

test('samples per cluster are capped, and shared fairly when there are very many', () => {
  assert.deepEqual(shareSamples([3, 50, 10]), [3, MERGE_SAMPLES, 10]);
  const shared = shareSamples([3, 50, 50, 2], 30, 40);
  assert.equal(shared[0], 3);
  assert.equal(shared[3], 2);
  assert.ok(shared.reduce((s, n) => s + n, 0) <= 40);
  assert.ok(Math.abs(shared[1]! - shared[2]!) <= 1, 'the rest is split evenly');
  const many = shareSamples(Array.from({ length: 80 }, () => 30));
  assert.ok(many.reduce((s, n) => s + n, 0) <= 1200 && many.every((n) => n === 15));
});
