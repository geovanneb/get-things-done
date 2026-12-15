import test from 'node:test';
import assert from 'node:assert/strict';
import { voicesOfLabels } from '../src/services/transcription/engine';
import { DUPLICATE_SIMILAR, EXPECTED_JOIN, heardTwice, JOIN_SIMILAR, LEAST_GROUP_SECONDS, MERGE_SAMPLES, mergeClusters, mergedSpeakerTurns, shareSamples, talkOver, type Cluster } from '../src/services/transcription/merge';
import { speakerCuts, speakerTurns, speakerOf } from '../src/services/transcription/parts';
import { expectedSpeakers, speakersOf } from '../src/services/transcription/speakerJob';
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
  return { id, embeddings, intervals: stretches.map(([start, end]) => ({ start, end })) };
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

test('two groups that talk over each other are not joined when they only sound alike', () => {
  // Alike enough to join (0.7), and speaking at the same time for 10 of their 30 seconds: two people.
  const over = mergeClusters([cluster(1, [[0, 30]], [voice(0)]), cluster(2, [[20, 50]], [at(0.7)])]);
  assert.notEqual(over.get(1), over.get(2));
  assert.ok(over.get(1)! > 0 && over.get(2)! > 0, 'both keep a label');
  // Without the guard they would be joined: it is the overlap that keeps them apart.
  const unguarded = mergeClusters([cluster(1, [[0, 30]], [voice(0)]), cluster(2, [[20, 50]], [at(0.7)])], { guard: false });
  assert.equal(unguarded.get(1), unguarded.get(2));
  // The brief overlap where one voice gives way to the next does not count.
  const brief = mergeClusters([cluster(1, [[0, 30]], [voice(0)]), cluster(2, [[29, 59]], [at(0.7)])]);
  assert.equal(brief.get(1), brief.get(2));
  // A joined group is checked as a whole: 3 talks over 1 and over 2 for 3 seconds each, too little alone, but 6 seconds
  // over the group they make once joined (1 and 2 are more alike, so they join first).
  const third = mergeClusters([
    cluster(1, [[0, 30]], samplesOf(voice(0))),
    cluster(2, [[40, 70]], samplesOf(voice(0))),
    cluster(3, [[27, 33], [67, 73]], [at(0.7)]),
  ]);
  assert.equal(third.get(1), third.get(2));
  assert.notEqual(third.get(3), third.get(1));
  assert.equal(groups(mergeClusters([cluster(1, [[0, 30]], samplesOf(voice(0))), cluster(3, [[27, 33]], [at(0.7)])])), 1, 'one of them alone would join');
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

test('two groups join at the threshold, not below it', () => {
  const pair = (c: number) => mergeClusters([cluster(1, [[0, 30]], [voice(0)]), cluster(2, [[30, 60]], [at(c)])]);
  assert.equal(groups(pair(JOIN_SIMILAR + 0.001)), 1);
  assert.equal(groups(pair(JOIN_SIMILAR - 0.001)), 2);
  assert.equal(groups(mergeClusters([cluster(1, [[0, 30]], [voice(0)]), cluster(2, [[30, 60]], [at(0.5)])], { join: 0.45 })), 1, 'the threshold can be set');
});

test('a joined group compares with the mean of all its samples, not of the two means or the first one', () => {
  const deg = (d: number) => Array.from({ length: DIM }, (_, i) => (i === 0 ? Math.cos((d * Math.PI) / 180) : i === 1 ? Math.sin((d * Math.PI) / 180) : 0));
  // Joining at 0.55, the angles chosen for it. 1 (two samples at 0°) and 2 (40°) join first. Their mean of all samples is at about 13°, 55° from 3 (-42°): cosine
  // 0.57, so 3 joins. The mean of the two means (20°) would be 62° away (0.47), and 2's own mean 82° away.
  const weighted = mergeClusters([cluster(1, [[0, 30]], [deg(0), deg(0)]), cluster(2, [[30, 60]], [deg(40)]), cluster(3, [[60, 90]], [deg(-42)])], { join: 0.55 });
  assert.equal(groups(weighted), 1);
  // 1 (0°) and 2 (four samples at 30°) join first; the mean of all is at about 24°, 74° from 3 (-50°): 3 stays apart.
  // Keeping 1's own mean would have joined it (50°: 0.64).
  const first = mergeClusters([cluster(1, [[0, 30]], [deg(0)]), cluster(2, [[30, 60]], [deg(30), deg(30), deg(30), deg(30)]), cluster(3, [[60, 90]], [deg(-50)])], { join: 0.55 });
  assert.equal(first.get(1), first.get(2));
  assert.notEqual(first.get(3), first.get(1));
  // Exactly at the threshold joins: these two are exactly 0.5 alike.
  const half = Array.from({ length: DIM }, (_, i) => (i < 4 ? 0.5 : 0));
  assert.equal(groups(mergeClusters([cluster(1, [[0, 30]], [voice(0)]), cluster(2, [[30, 60]], [half])], { join: 0.5 })), 1);
  assert.equal(groups(mergeClusters([cluster(1, [[0, 30]], [voice(0)]), cluster(2, [[30, 60]], [half])], { join: 0.5 + 1e-9 })), 2);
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

test('where two clusters of one voice overlap, the transcript sees one voice and samples skip the overlap', () => {
  const raw = [{ start: 0, end: 12, speaker: 1 }, { start: 10, end: 22, speaker: 2 }, { start: 25, end: 40, speaker: 3 }];
  const turns = mergedSpeakerTurns(raw, new Map([[1, 1], [2, 1], [3, 2]]), 40);
  assert.deepEqual(turns, [{ start: 0, end: 12, speaker: 1 }, { start: 10, end: 22, speaker: 1 }, { start: 25, end: 40, speaker: 2 }]);
  assert.deepEqual(speakerCuts(turns), [25], 'no cut inside the joined voice');
  assert.equal(speakerOf(10, 12, turns), 1, 'the stretch both clusters cover is that voice');
  assert.equal(speakerOf(10, 12, turns.slice(0, 2)), 1, 'with or without another voice elsewhere');
  // The overlap counts once: 2 s of the voice and 0.7 s of another is not clearly the voice (counted twice, it would be).
  assert.equal(speakerOf(10, 12, [...turns, { start: 11, end: 11.7, speaker: 2 }]), undefined);
  const clean = cleanIntervals(turns, 1);
  assert.ok(clean.length > 0);
  for (const i of clean) assert.ok(i.end <= 10 || i.start >= 12, `${i.start}-${i.end} is one sound alone`);
  assert.ok(clean.some((i) => i.end <= 10) && clean.some((i) => i.start >= 12), 'both sides of the overlap are still used');
});

test('three clusters: a pair that talks over each other stays apart after either joins a third', () => {
  // A (0-30 s) and B (25-125 s) overlap 5 s, a sixth of A: two people. C (130-230 s) sounds exactly like A, and B is
  // close to A. A joins C first; then 5 s is only 5% of the joined group, but A and B were already found apart.
  const map = mergeClusters([cluster(1, [[0, 30]], [voice(0)]), cluster(2, [[25, 125]], [at(0.7)]), cluster(3, [[130, 230]], [voice(0)])]);
  assert.equal(map.get(1), map.get(3));
  assert.notEqual(map.get(2), map.get(1));
  assert.ok(map.get(2)! > 0);
});

test('two groups that overlap but sound the same are one voice the detection heard twice: they are joined', () => {
  // The detection gave one person two clusters for the same stretch (about 20 s of 80): as alike as one voice gets.
  const twice = mergeClusters([cluster(1, [[0, 60], [100, 200]], [voice(0)]), cluster(2, [[40, 80], [210, 250]], [at(0.9)])]);
  assert.equal(twice.get(1), twice.get(2));
  assert.ok(twice.get(1)! > 0);
  // At the bound, not below it; and a pair that only sounds alike stays apart (previous test).
  const near = (c: number) => mergeClusters([cluster(1, [[0, 60], [100, 200]], [voice(0)]), cluster(2, [[40, 80], [210, 250]], [at(c)])]);
  assert.equal(groups(near(DUPLICATE_SIMILAR + 0.001)), 1);
  assert.equal(groups(near(DUPLICATE_SIMILAR - 0.01)), 2);
  assert.equal(heardTwice(0.9), true);
  assert.equal(heardTwice(0.8), false);
  // Each such join is told, for the job's log; a join without overlap is not.
  const told: [number, number][] = [];
  mergeClusters([cluster(1, [[0, 60], [100, 200]], [voice(0)]), cluster(2, [[40, 80], [210, 250]], [at(0.9)]), cluster(3, [[300, 400]], [voice(0)])], { onHeardTwice: (s, o) => told.push([s, o]) });
  assert.equal(told.length, 1);
  assert.ok(told[0]![0] > DUPLICATE_SIMILAR && Math.abs(told[0]![1] - 20) < 1e-9, 'its similarity and 20 s of overlap');
});

test('with the people expected, more labels than one extra are joined into the voice they sound most like', () => {
  // Two people with 300 s each; two smaller groups that sound a bit like them (0.6: under the join, over the bound);
  // one more that sounds like nobody.
  const tilted = (c: number) => Array.from({ length: DIM }, (_, i) => (i === 2 ? c : i === 3 ? Math.sqrt(1 - c * c) : 0));
  const clusters = [
    cluster(1, [[0, 300]], [voice(0)]),
    cluster(2, [[300, 600]], [voice(2)]),
    cluster(3, [[600, 640]], [at(0.6)]),
    cluster(4, [[640, 670]], [tilted(0.6)]),
    cluster(5, [[670, 695]], [voice(9)]),
  ];
  assert.equal(groups(mergeClusters(clusters)), 5, 'without a count, as they are');
  const two = mergeClusters(clusters, { expected: 2 });
  assert.equal(groups(two), 3, 'two expected: three labels at most');
  assert.equal(two.get(3), two.get(1));
  assert.equal(two.get(4), two.get(2));
  assert.ok(two.get(5)! > 0 && two.get(5) !== two.get(1) && two.get(5) !== two.get(2), 'the smallest sounds like nobody: kept, the next joins');
  assert.equal(groups(mergeClusters(clusters, { expected: 3 })), 4, 'three expected: four labels');
  assert.equal(groups(mergeClusters(clusters, { expected: 4 })), 5);
  // Never under the bound, and never across the overlap guard.
  const far = clusters.map((c) => (c.id === 3 ? cluster(3, [[600, 640]], [at(EXPECTED_JOIN - 0.05)]) : c.id === 4 ? cluster(4, [[640, 670]], [tilted(EXPECTED_JOIN - 0.05)]) : c));
  assert.equal(groups(mergeClusters(far, { expected: 2 })), 5);
  const talking = clusters.map((c) => (c.id === 3 ? cluster(3, [[200, 240]], [at(0.6)]) : c));
  const guarded = mergeClusters(talking, { expected: 2 });
  assert.notEqual(guarded.get(3), guarded.get(1), 'it talks over the voice it sounds like');
  assert.equal(groups(guarded), 4);
  assert.equal(groups(mergeClusters(clusters, { expected: 0 })), 5, 'no count, no bound');
});

test('too few people expected never joins people with real speech', () => {
  // Four people of 300 s each, 0.6 alike to one another (under the join, over the bound), and only two expected.
  const alike = (k: number) => Array.from({ length: DIM }, (_, i) => (i === 0 ? Math.sqrt(0.6) : i === k + 1 ? Math.sqrt(0.4) : 0));
  const four = [0, 1, 2, 3].map((k) => cluster(k + 1, [[k * 300, k * 300 + 300]], [alike(k)]));
  assert.equal(groups(mergeClusters(four, { expected: 2 })), 4);
  assert.equal(groups(mergeClusters(four, { expected: 2, expectedSmall: Infinity })), 3, 'it is the fragment limit that keeps them');
});

test('with the people expected, a fragment is not joined into a group it talks over once that group has grown', () => {
  // 1 and 2 are one voice and join; 3 (a 40 s fragment, 0.6 like them) talks over each for 3 s, too little alone, but
  // 6 s over the joined group. 4 is someone else. One expected: two labels at most, but 3 may not join the first voice.
  const clusters = [
    cluster(1, [[0, 150]], [voice(0)]),
    cluster(2, [[200, 350]], [voice(0)]),
    cluster(3, [[147, 167], [347, 367]], [at(0.6)]),
    cluster(4, [[400, 700]], [voice(2)]),
  ];
  const map = mergeClusters(clusters, { expected: 1 });
  assert.equal(map.get(1), map.get(2));
  assert.notEqual(map.get(3), map.get(1));
  assert.equal(groups(map), 3);
  assert.equal(groups(mergeClusters(clusters.map((c) => (c.id === 3 ? cluster(3, [[170, 190], [370, 390]], [at(0.6)]) : c)), { expected: 1 })), 2, 'not talking over it, it joins');
});

test('the people expected: each once, plus the one recording, and unknown when nobody is listed', () => {
  assert.equal(expectedSpeakers([]), undefined);
  assert.equal(expectedSpeakers([{ ref: 'me', name: 'Me' }]), undefined);
  assert.equal(expectedSpeakers([{ name: 'Kim Park', ref: 'STK-0002' }, { name: 'Design team', ref: 'GRP-0001' }]), undefined, 'a group: how many came is unknown');
  assert.equal(expectedSpeakers([{ name: 'Kim Park', ref: 'STK-0002' }]), 2);
  assert.equal(expectedSpeakers([{ name: 'Kim Park', ref: 'STK-0002' }, { name: 'Kim', ref: 'STK-0002' }, { name: 'Lee Chan' }, { name: 'lee  chan ' }, { ref: 'me', name: 'Me' }]), 3);
});

test('a group\'s speech is its time: two of its clusters that overlap count once', () => {
  // Without the guard, 1 and 2 (one voice) join: 24 seconds of turns, but only 16 seconds of time.
  const map = mergeClusters([cluster(1, [[0, 12]], samplesOf(voice(0))), cluster(2, [[4, 16]], samplesOf(voice(0))), cluster(3, [[100, 400]], samplesOf(voice(1)))], { guard: false });
  assert.equal(map.get(1), map.get(2));
  assert.equal(map.get(1), 0, 'less than 20 seconds');
});

test('once voices were left without a label, a part nobody was heard in is not given to the one voice left', () => {
  // Three voices detected; two were too little to keep (6 seconds of sound with no label), one is left.
  const turns = [{ start: 0, end: 30, speaker: 1 }, { start: 40, end: 43, speaker: 0 }, { start: 50, end: 53, speaker: 0 }, { start: 60, end: 90, speaker: 1 }];
  assert.equal(speakerOf(95, 100, turns), undefined, 'a sentence after the last turn: nobody heard there');
  assert.equal(speakerOf(40, 43, turns), undefined, 'a reply heard only as a sound with no label');
  assert.equal(speakerOf(28, 33, turns), 1, 'a sentence the voice was heard in, even briefly');
  // With hardly any such sound (a cough), the one voice still takes a sentence nobody was heard in, as before.
  assert.equal(speakerOf(95, 100, [{ start: 0, end: 30, speaker: 1 }, { start: 40, end: 41, speaker: 0 }]), 1);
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

// ---- the speakers job after the detection, with a fake detection and a fake model ------------------------------------

/** A fake model: the embedding of the person who speaks in the middle of the stretch, as the detection's turns say. */
function fakeModel(raw: { start: number; end: number; speaker: number }[], person: (cluster: number) => number) {
  const calls = new Map<string, number>();
  const embed = (i: { start: number; end: number }) => {
    const key = `${i.start}-${i.end}`;
    calls.set(key, (calls.get(key) ?? 0) + 1);
    const middle = (i.start + i.end) / 2;
    const turn = raw.find((t) => t.start <= middle && middle < t.end);
    return turn ? samplesOf(voice(person(turn.speaker)), 1)[0]! : null;
  };
  return { embed, calls };
}
// Two people taking turns of 25 seconds; the detection numbered the first person's turns 0 and 2, the second's 1 and 3.
const twoPeople = Array.from({ length: 8 }, (_, n) => ({ start: n * 26, end: n * 26 + 25, speaker: n % 4 }));
const personOf = (cluster: number) => cluster % 2;

test('the speakers job joins the detection\'s clusters, its cluster 0 included, and embeds each stretch once', () => {
  const model = fakeModel(twoPeople, personOf);
  const { turns, voices } = speakersOf(twoPeople, 300, model.embed, { identify: true });
  assert.deepEqual(turns.map((t) => t.speaker), [1, 2, 1, 2, 1, 2, 1, 2], 'cluster 0 is the first person, Speaker 1');
  assert.deepEqual(voices?.map((v) => v.speaker), [1, 2], 'suggestions for the joined speakers');
  assert.ok([...model.calls.values()].every((n) => n === 1), 'no stretch embedded twice');
  const plain = speakersOf(twoPeople, 300, fakeModel(twoPeople, personOf).embed);
  assert.deepEqual(plain.turns, turns, 'without Recognize known voices, joined just the same');
  assert.equal(plain.voices, undefined, 'and no voices');
});

test('the speakers job takes how many people were expected', () => {
  // Four clusters of 60, 60, 25 and 60 s: the third sounds a bit like the first (0.6), the fourth like nobody.
  const raw = [{ start: 0, end: 60, speaker: 0 }, { start: 61, end: 121, speaker: 1 }, { start: 122, end: 147, speaker: 2 }, { start: 148, end: 208, speaker: 3 }];
  const embed = (i: { start: number; end: number }) => {
    const c = raw.find((t) => t.start <= i.start && i.end <= t.end)!.speaker;
    return c === 0 ? voice(0) : c === 2 ? at(0.6) : voice(c + 5);
  };
  const labels = (turns: { speaker: number }[]) => new Set(turns.map((t) => t.speaker).filter((s) => s > 0)).size;
  assert.equal(labels(speakersOf(raw, 210, embed).turns), 4);
  const two = speakersOf(raw, 210, embed, { expected: 2 }).turns;
  assert.equal(labels(two), 3);
  assert.equal(two[2]!.speaker, two[0]!.speaker, 'the small one joined the voice it sounds like');
});

test('a fragment joined only for the expected count keeps the label but is never a sample of that voice', () => {
  // Four people of 30, 25, 70 and 70 s; the first two 0.6 alike, the rest unlike anyone; two expected.
  const raw = [{ start: 0, end: 30, speaker: 0 }, { start: 31, end: 56, speaker: 1 }, { start: 57, end: 127, speaker: 2 }, { start: 128, end: 198, speaker: 3 }];
  const embed = (i: { start: number; end: number }) => {
    const c = raw.find((t) => t.start <= i.start && i.end <= t.end)!.speaker;
    return c === 0 ? voice(0) : c === 1 ? at(0.6) : voice(c + 5);
  };
  for (const identify of [false, true]) {
    const { turns, voices } = speakersOf(raw, 200, embed, { expected: 2, identify });
    assert.equal(turns[1]!.speaker, turns[0]!.speaker, 'one label in the transcript');
    assert.equal(turns[1]!.unsure, true);
    assert.equal(turns[0]!.unsure, undefined);
    // What is kept for Remember voice later: the label's clean stretches, rebuilt from the turns.
    const kept = voicesOfLabels(turns, [[turns[0]!.speaker, 1]], []);
    assert.ok(kept[0]!.intervals.length > 0);
    assert.ok(kept[0]!.intervals.every((i) => i.end <= 30), 'only the first person\'s speech');
    if (identify) {
      const first = voices!.find((v) => v.speaker === turns[0]!.speaker)!;
      assert.ok(first.seconds > 0 && first.seconds <= 30, 'suggestions compare only the first person\'s speech');
      assert.ok(first.centroid[0]! > 0.99, 'their voice alone');
    } else assert.equal(voices, undefined);
  }
});

test('a join of one voice heard twice is told through the speakers job', () => {
  // One person, two clusters overlapping for 20 s: as alike as one voice gets.
  const raw = [{ start: 0, end: 60, speaker: 0 }, { start: 40, end: 100, speaker: 1 }, { start: 110, end: 200, speaker: 2 }];
  const embed = (i: { start: number; end: number }) => {
    const c = raw.find((t) => t.start <= i.start && i.end <= t.end)!.speaker;
    return c === 0 ? voice(0) : c === 1 ? at(0.95) : voice(4);
  };
  const told: [number, number][] = [];
  const { turns } = speakersOf(raw, 200, embed, { onHeardTwice: (s, o) => told.push([s, o]) });
  assert.equal(turns[0]!.speaker, turns[1]!.speaker);
  assert.equal(told.length, 1);
  assert.ok(Math.abs(told[0]![1] - 20) < 1e-9);
  const logs: string[] = [];
  speakersOf(raw, 200, embed, { log: (m) => logs.push(m) });
  assert.deepEqual(logs, ['Joining speakers: one voice heard twice (similarity 0.95, overlap 20.0 s)'], 'without a listener, in the log');
});

test('a grown group that talks over a third is kept apart from it, also after it grows again', () => {
  // A and B are one voice; C talks over each for 3 s (too little alone), 6 s of 40 over both, 0.77 alike. D sounds
  // like A and B and joins them next: then 6 s would be only 6% of C, but A+B and C were already found apart.
  const angle = (deg: number) => Array.from({ length: DIM }, (_, i) => (i === 0 ? Math.cos(deg * Math.PI / 180) : i === 1 ? Math.sin(deg * Math.PI / 180) : 0));
  const abc = [cluster(1, [[0, 20]], [angle(0)]), cluster(2, [[30, 50]], [angle(0)]), cluster(3, [[17, 27], [47, 137]], [angle(40)])];
  assert.equal(groups(mergeClusters(abc)), 2);
  const map = mergeClusters([...abc, cluster(4, [[140, 240]], [angle(-10)])]);
  assert.equal(map.get(1), map.get(4));
  assert.notEqual(map.get(3), map.get(1));
  assert.equal(groups(map), 2);
});

test('the speakers job keeps the detection\'s speakers when joining fails or has nothing to go on', () => {
  const asDetected = speakerTurns(twoPeople, 300);
  const logs: string[] = [];
  const log = (m: string) => logs.push(m);
  const broken = speakersOf(twoPeople, 300, () => { throw new Error('the model broke'); }, { log });
  assert.deepEqual(broken.turns, asDetected);
  // A model that tells nothing from any stretch: not a recording of short sounds, a failure.
  const silent = speakersOf(twoPeople, 300, () => null, { log });
  assert.deepEqual(silent.turns, asDetected);
  // No clean stretch anywhere (everyone talks at once): nothing to judge by, so as detected too.
  const crowded = [{ start: 0, end: 30, speaker: 0 }, { start: 0, end: 30, speaker: 1 }, { start: 0, end: 30, speaker: 2 }];
  const model = fakeModel(crowded, (c) => c);
  assert.deepEqual(speakersOf(crowded, 30, model.embed, { log }).turns, speakerTurns(crowded, 30));
  assert.equal(model.calls.size, 0);
  assert.equal(logs.length, 3);
  assert.match(logs[0]!, /the model broke/);
  assert.match(logs[1]!, /no embedding/);
  assert.match(logs[2]!, /no clean speech/);
});
