import assert from 'node:assert/strict';
import { consentFor, currentSuggestions, speakerRows, speechLength, voiceTag } from './voiceprints';

const people = [{ id: 'STK-0001', name: 'Jane Doe' }, { id: 'STK-0002', name: 'Kim Park' }];
const base = { labels: ['Speaker 1', 'Speaker 2', 'Speaker 3'], names: [], suggestions: [], rememberable: ['Speaker 1', 'Speaker 2'], people, prints: undefined as { ref: string; damaged: boolean }[] | undefined, enabled: true };

// A suggestion shows for an unnamed speaker, with the stakeholder's current name.
const suggested = speakerRows({ ...base, suggestions: [{ label: 'Speaker 2', ref: 'STK-0002', score: 0.91 }] });
assert.deepEqual(suggested[1]!.suggestion, { label: 'Speaker 2', ref: 'STK-0002', score: 0.91, name: 'Kim Park' });
assert.equal(suggested[0]!.suggestion, null);

// Never for a named speaker, nor for someone who is no longer a stakeholder.
const named = speakerRows({ ...base, names: [{ label: 'Speaker 2', name: 'Jane Doe', ref: 'STK-0001' }], suggestions: [{ label: 'Speaker 2', ref: 'STK-0002', score: 0.91 }] });
assert.equal(named[1]!.suggestion, null, 'a named speaker gets no suggestion');
assert.equal(speakerRows({ ...base, suggestions: [{ label: 'Speaker 1', ref: 'STK-0009', score: 0.9 }] })[0]!.suggestion, null, 'a person who is gone is never suggested');
assert.equal(speakerRows({ ...base, suggestions: [{ label: 'Speaker 1', ref: 'me', score: 0.9 }] })[0]!.suggestion?.name, 'you');

// A voice forgotten since the suggestion was made suggests no one any more; while the voices are not read, all stay.
const made = [{ label: 'Speaker 1', ref: 'STK-0001', score: 0.9 }, { label: 'Speaker 2', ref: 'me', score: 0.8 }];
assert.deepEqual(currentSuggestions(made, [{ ref: 'me' }]), [made[1]], 'Jane Doe was forgotten');
assert.deepEqual(currentSuggestions(made, []), [], 'every voice forgotten');
assert.deepEqual(currentSuggestions(made, undefined), made, 'not read yet');

// The rows themselves drop a suggestion whose voice was forgotten since: the panel's rows follow the voices it reads.
const forgotten = speakerRows({ ...base, suggestions: [{ label: 'Speaker 2', ref: 'STK-0002', score: 0.91 }], prints: [{ ref: 'STK-0001', damaged: false }] });
assert.equal(forgotten[1]!.suggestion, null, 'Kim Park\'s voice was forgotten');
assert.equal(speakerRows({ ...base, suggestions: [{ label: 'Speaker 2', ref: 'STK-0002', score: 0.91 }], prints: [{ ref: 'STK-0002', damaged: false }] })[1]!.suggestion?.name, 'Kim Park', 'still remembered');

// Remembering: only a speaker named with a stakeholder, with speech of their own, whose voice is not remembered yet.
assert.equal(named[1]!.canRemember, true);
assert.equal(speakerRows({ ...base, names: [{ label: 'Speaker 1', name: 'Sam Rot' }] })[0]!.canRemember, false, 'a typed name is not a stakeholder');
assert.equal(speakerRows({ ...base, names: [{ label: 'Speaker 3', name: 'Jane Doe', ref: 'STK-0001' }] })[2]!.canRemember, false, 'no speech of their own');
const already = speakerRows({ ...base, names: [{ label: 'Speaker 1', name: 'Jane Doe', ref: 'STK-0001' }], prints: [{ ref: 'STK-0001', damaged: false }] })[0]!;
assert.equal(already.canRemember, false, 'remembered already: later naming adds to it by itself');
assert.equal(already.remembered, true);
assert.equal(speakerRows({ ...base, enabled: false, names: [{ label: 'Speaker 1', name: 'Jane Doe', ref: 'STK-0001' }] })[0]!.canRemember, false, 'off in Settings');

// Tags, worst first.
assert.deepEqual(voiceTag({ damaged: true, stakeholder: true, stale_model: false, ready: true }), { text: 'Cannot be read', warning: true });
assert.deepEqual(voiceTag({ damaged: false, stakeholder: false, stale_model: false, ready: true }), { text: 'No longer a stakeholder', warning: true });
assert.deepEqual(voiceTag({ damaged: false, stakeholder: true, stale_model: true, ready: true }), { text: 'Made with an older speaker model', warning: true });
assert.deepEqual(voiceTag({ damaged: false, stakeholder: true, stale_model: false, ready: false }), { text: 'Voice remembered, needs more speech', warning: false });
assert.deepEqual(voiceTag({ damaged: false, stakeholder: true, stale_model: false, ready: true }), { text: 'Voice remembered', warning: false });

assert.equal(consentFor('{person} agreed. Ask {person}.', 'Kim Park'), 'Kim Park agreed. Ask Kim Park.');
assert.equal(speechLength(45.4), '45 s');
assert.equal(speechLength(125), '2 min 5 s');
assert.equal(speechLength(120), '2 min');
console.log('voiceprints: ok');

// ---- the speakers panel ----
import { NOT_NAMED, personOf, personOptions, personValue, secondsOfTime, SOMEONE_ELSE, speakerEvidence, speakersSummary } from './voiceprints';

const ev = speakerEvidence([
  { time: '00:00:00', speaker: 'Speaker 1', text: 'Welcome back.' },
  { time: '00:00:07', speaker: 'Speaker 2', text: 'I shared the table.' },
  { time: '00:00:20', text: 'Not clear whose.' },
  { time: '00:00:27', speaker: 'Speaker 1', text: 'That matches.' },
]);
assert.deepEqual(ev.get('Speaker 1'), { first: { time: '00:00:00', text: 'Welcome back.' }, count: 2 });
assert.equal(ev.get('Speaker 2')?.count, 1);
assert.equal(secondsOfTime('01:02:03'), 3723);
assert.equal(secondsOfTime('02:03'), 123);
assert.equal(secondsOfTime('soon'), null);

const choices = [
  { option: 'Kim Park (STK-0002)', person: { name: 'Kim Park', ref: 'STK-0002' } },
  { option: 'Sam Rot', person: { name: 'Sam Rot' } },
  { option: 'Jane Doe (STK-0001)', person: { name: 'Jane Doe', ref: 'STK-0001' } },
];
const opts = personOptions({ label: 'Speaker 1', choices, expected: new Set(['STK-0002', 'name:sam rot']), names: [{ label: 'Speaker 2', name: 'Jane Doe', ref: 'STK-0001' }, { label: 'Speaker 1', name: 'Pat Typed' }] });
assert.deepEqual(opts.map((o) => [o.value, o.label, o.group]), [
  [NOT_NAMED, 'Not named yet', undefined],
  ['ref:me', 'You', 'Expected at this meeting'],
  ['ref:STK-0002', 'Kim Park (STK-0002)', 'Expected at this meeting'],
  ['name:Sam Rot', 'Sam Rot', 'Expected at this meeting'],
  ['ref:STK-0001', 'Jane Doe (STK-0001) · also Speaker 2', 'Other stakeholders'],
  ['name:Pat Typed', 'Pat Typed', 'Named by hand'],
  [SOMEONE_ELSE, 'Someone else…', undefined],
], 'expected people first, you among them, who is taken says so, a typed name stays');
const withMe = personOptions({ label: 'Speaker 1', choices: [{ option: 'Alex Morgan', person: { name: 'Alex Morgan', ref: 'me' } }], expected: new Set(['me']), names: [] });
assert.deepEqual(withMe[1], { value: 'ref:me', label: 'Alex Morgan (you)', group: 'Expected at this meeting' });
assert.deepEqual(personOf('ref:STK-0002', choices, []), { name: 'Kim Park', ref: 'STK-0002' });
assert.deepEqual(personOf('ref:me', choices, []), { name: 'Me', ref: 'me' });
assert.deepEqual(personOf('name:Pat Typed', choices, [{ label: 'Speaker 1', name: 'Pat Typed' }]), { name: 'Pat Typed' });
assert.equal(personOf(NOT_NAMED, choices, []), null);
assert.equal(personOf(SOMEONE_ELSE, choices, []), null);
assert.equal(personValue({ name: 'Kim Park', ref: 'STK-0002' }), 'ref:STK-0002');

assert.equal(speakersSummary([{ named: undefined, suggestion: { label: 'Speaker 1', ref: 'me', score: 0.9, name: 'you' } }, { named: { label: 'Speaker 2', name: 'Kim' }, suggestion: null }, { named: undefined, suggestion: null }]), '1 of 3 speakers named · 1 suggestion to review');
assert.equal(speakersSummary([{ named: { label: 'Speaker 1', name: 'Kim' }, suggestion: null }]), '1 of 1 speaker named');
assert.equal(speakersSummary([{ named: { label: 'Speaker 1', name: 'Kim' }, suggestion: null }, { named: { label: 'Speaker 2', name: 'Lee' }, suggestion: null }]), '2 of 2 speakers named');
assert.equal(speakersSummary([{ named: undefined, suggestion: null }]), '0 of 1 speaker named');
console.log('speakers panel: ok');

// ---- names on a reviewed meeting's original transcript (#517) ----
import { originalFor, originalRememberable, originalsFor, originalVoiceNote } from './voiceprints';
import type { OriginalSpeakers, SpeakerName } from '@/types';

const original = (over: Partial<OriginalSpeakers> = {}): OriginalSpeakers => ({
  recording: 'a.wav', file: 'MQ-2026-0001-a.wav', audio: 'MQ-2026-0001-a.wav', transcript: 'MQ-2026-0001-a.transcript.md', transcript_sha256: 'a'.repeat(64),
  labels: [{ label: 'Speaker 1', seconds: 4, can_remember: true }, { label: 'Speaker 2', seconds: 0, can_remember: false }],
  names: [], audio_kept: true, timings: true, shown: true, ...over,
});
const two = [original(), original({ recording: 'b.wav', file: 'MQ-2026-0001-b.wav', audio: 'MQ-2026-0001-b.wav', transcript_sha256: 'b'.repeat(64) })];
// The panel belongs to the source on the page: by its own file, never another recording's "Speaker 1".
assert.equal(originalFor(two, { file: 'MQ-2026-0001-b.wav' })?.recording, 'b.wav');
assert.equal(originalFor(two, { file: 'MQ-2026-0001-a.wav' })?.recording, 'a.wav');
assert.equal(originalFor(two, { file: 'MQ-2026-0001-notes.md' }), null, 'notes have no speakers to name');
assert.equal(originalFor(two, undefined), null);
assert.equal(originalFor(undefined, { file: 'MQ-2026-0001-a.wav' }), null, 'an older dashboard sends none');
// Another version in use shows other text: its names are not this transcript's.
assert.equal(originalFor([original({ shown: false })], { file: 'MQ-2026-0001-a.wav' }), null);
// A recording whose audio was not kept is shown by its transcript.
assert.equal(originalFor([original({ file: 'MQ-2026-0001-a.transcript.md', audio: null, audio_kept: false })], { file: 'MQ-2026-0001-a.transcript.md' })?.recording, 'a.wav');
// Two recordings without kept audio can share one transcript: both are offered, and the picked one is named.
const twins = [original({ file: 'T.md', audio: null }), original({ recording: 'b.wav', file: 'T.md', audio: null })];
assert.deepEqual(originalsFor(twins, { file: 'T.md' }).map((o) => o.recording), ['a.wav', 'b.wav']);
assert.equal(originalFor(twins, { file: 'T.md' })?.recording, 'a.wav', 'the first until one is picked');
assert.equal(originalFor(twins, { file: 'T.md' }, 'b.wav')?.recording, 'b.wav');
assert.equal(originalFor(twins, { file: 'T.md' }, 'gone.wav')?.recording, 'a.wav', 'a pick from another source falls back');

// Remember voice: only labels with stretches of their own, the recording kept and the timings kept.
assert.deepEqual(originalRememberable(original()), ['Speaker 1']);
assert.deepEqual(originalRememberable(original({ audio_kept: false })), [], 'audio not kept');
assert.deepEqual(originalRememberable(original({ timings: false })), [], 'reviewed before the timings were kept');
assert.equal(originalVoiceNote(original()), 'none');
assert.equal(originalVoiceNote(original({ timings: false })), 'transcribe_again', 'Transcribe again can make them while the recording is kept');
assert.equal(originalVoiceNote(original({ audio_kept: false, timings: false })), 'not_kept');
// The rows: a typed name can label the text, only a stakeholder can be remembered, recognition off offers nothing.
const rowsOf = (names: SpeakerName[], enabled = true) => speakerRows({ labels: ['Speaker 1', 'Speaker 2'], names, suggestions: [], rememberable: originalRememberable(original()), people, prints: [], enabled });
assert.equal(rowsOf([{ label: 'Speaker 1', name: 'Pat Typed' }])[0]!.canRemember, false);
assert.equal(rowsOf([{ label: 'Speaker 1', name: 'Kim Park', ref: 'STK-0002' }])[0]!.canRemember, true);
assert.equal(rowsOf([{ label: 'Speaker 2', name: 'Kim Park', ref: 'STK-0002' }])[1]!.canRemember, false, 'no speech of their own');
assert.equal(rowsOf([{ label: 'Speaker 1', name: 'Kim Park', ref: 'STK-0002' }], false)[0]!.canRemember, false, 'recognition off');
console.log('original transcript names: ok');
