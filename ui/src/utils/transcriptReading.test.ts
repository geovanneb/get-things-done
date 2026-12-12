import assert from 'node:assert/strict';
import { pickSource, queuedSourceFor, queuedSources, readKey, readableTranscript, shownSource, speakerLabelsOf, transcriptOnItsWay, transcriptParts, transcriptTurns } from './transcriptReading';
import type { QueuedMeeting } from '@/types';

const meeting = (files: QueuedMeeting['files']) => ({ id: 'MQ-2026-0001', files }) as QueuedMeeting;
const draft = { transcript: 'live.transcript.md', transcript_sha256: 'a', model: 'fast', language: 'auto', seconds: 1 };

assert.deepEqual(readableTranscript(meeting([{ name: 'a.wav', recording: { status: 'running', draft } }] as unknown as QueuedMeeting['files'])), { name: 'live.transcript.md', final: false, file: 'a.wav', sha256: 'a', names: [] }, 'the live text while the accurate one is made');
assert.deepEqual(readableTranscript(meeting([{ name: 'a.wav', recording: { status: 'done', transcript: 'a.transcript.md', transcript_sha256: 'b', draft } }] as unknown as QueuedMeeting['files'])), { name: 'a.transcript.md', final: true, file: 'a.wav', sha256: 'b', names: [], suggestions: [], modelSha: null, rememberable: [], moves: [] }, 'the final one first');
// Suggestions and stretches count only for the transcript with their hash, like names.
const voices = { transcript_sha256: 'b', voices: [{ label: 'Speaker 1', intervals: [[1, 3]], seconds: 2 }, { label: 'Speaker 2', intervals: [], seconds: 0 }] };
const hints = { transcript_sha256: 'b', model_sha256: 'm', items: [{ label: 'Speaker 2', ref: 'STK-0002', score: 0.9 }] };
const read = (sha: string) => readableTranscript(meeting([{ name: 'a.wav', recording: { status: 'done', transcript: 'a.md', transcript_sha256: sha, speaker_voices: voices, speaker_suggestions: hints } }] as unknown as QueuedMeeting['files']));
assert.deepEqual([read('b')?.suggestions, read('b')?.modelSha, read('b')?.rememberable], [hints.items, 'm', ['Speaker 1']], 'only a speaker with speech of their own can be remembered');
assert.deepEqual([read('c')?.suggestions, read('c')?.modelSha, read('c')?.rememberable], [[], null, []], 'those of an earlier transcript do not count');
const withVoices = meeting([{ name: 'a.wav', recording: { status: 'done', transcript: 'a.md', transcript_sha256: 'b', speaker_voices: voices } }, { name: 'notes.txt' }] as unknown as QueuedMeeting['files']);
assert.deepEqual(speakerLabelsOf(withVoices, 'a.wav', 'b'), ['Speaker 1', 'Speaker 2']);
assert.deepEqual(speakerLabelsOf(withVoices, 'a.wav', 'c'), [], 'another transcript');
assert.deepEqual(speakerLabelsOf(withVoices, 'notes.txt', 'b'), [], 'a file without a recording');
assert.deepEqual(speakerLabelsOf(withVoices, 'gone.wav', 'b'), [], 'a file that is not there (the page once crashed here)');
const named = { transcript_sha256: 'b', names: [{ label: 'Speaker 1', name: 'Kim Park' }] };
assert.deepEqual(readableTranscript(meeting([{ name: 'a.wav', recording: { status: 'done', transcript: 'a.md', transcript_sha256: 'b', speaker_names: named } }] as unknown as QueuedMeeting['files']))?.names, named.names);
assert.deepEqual(readableTranscript(meeting([{ name: 'a.wav', recording: { status: 'done', transcript: 'a.md', transcript_sha256: 'c', speaker_names: named } }] as unknown as QueuedMeeting['files']))?.names, [], 'names of an earlier transcript do not count');
assert.equal(readableTranscript(meeting([{ name: 'a.wav', recording: { status: 'pending' } }] as unknown as QueuedMeeting['files'])), null);
assert.equal(readableTranscript(meeting([{ name: 'notes.txt' }] as unknown as QueuedMeeting['files'])), null);
assert.deepEqual(readableTranscript(meeting([
  { name: 'a.wav', recording: { status: 'done', transcript: 'a.md', transcript_sha256: 'a' } },
  { name: 'b.wav', recording: { status: 'done', transcript: 'b.md', transcript_sha256: 'b' } },
] as unknown as QueuedMeeting['files']), 'b.wav')?.name, 'b.md', 'the recording asked for');

// The accurate pass stopped part way and the live draft stays: both can be read, each opened as itself, whether from
// its Read it button (by its file) or from a search hit for words only it has (the hit names its file).
{
  const both = meeting([
    { name: 'call.wav', recording: { status: 'partial', transcript: 'call.transcript.md', transcript_sha256: 'p', draft: { ...draft, transcript: 'call.live.transcript.md' } } },
    { name: 'notes.txt' },
  ] as unknown as QueuedMeeting['files']);
  const sources = queuedSources(both);
  assert.deepEqual(sources.map((s) => [s.key, s.kind, s.recording, s.url]), [
    ['call.transcript.md', 'final', 'call.wav', '/api/meeting-queue/MQ-2026-0001/transcripts/call.transcript.md'],
    ['call.live.transcript.md', 'draft', 'call.wav', '/api/meeting-queue/MQ-2026-0001/transcripts/call.live.transcript.md'],
    ['notes.txt', 'file', null, '/api/meetings/MQ-2026-0001/text/notes.txt'],
  ], 'the partial transcript and the live draft, side by side');
  assert.equal(queuedSourceFor(sources, 'call.live.transcript.md')?.url, '/api/meeting-queue/MQ-2026-0001/transcripts/call.live.transcript.md', 'the draft opens the draft');
  assert.equal(queuedSourceFor(sources, 'call.transcript.md')?.url, '/api/meeting-queue/MQ-2026-0001/transcripts/call.transcript.md', 'the partial opens the partial');
  assert.equal(queuedSourceFor(sources, 'call.wav')?.key, 'call.transcript.md', 'a link naming the recording opens its first text');
  assert.equal(queuedSourceFor(sources, 'gone.md'), undefined);
  // A transcript added as a file of a recording is never listed twice.
  assert.deepEqual(queuedSources(meeting([
    { name: 'a.wav', recording: { status: 'running', draft } }, { name: 'live.transcript.md' },
  ] as unknown as QueuedMeeting['files'])).map((s) => s.key), ['live.transcript.md']);
}

// What each Read it button opens, and where the reader stays when the text it showed goes.
{
  const partial = { transcript: 'call.transcript.md', draft: { ...draft, transcript: 'call.live.transcript.md' } };
  assert.equal(readKey('call.wav', partial, 'draft'), 'call.live.transcript.md', 'the live one Read it opens the draft');
  assert.equal(readKey('call.wav', partial, 'final'), 'call.transcript.md', 'the partial Read it opens the partial');
  assert.equal(readKey('call.wav', { draft: { ...draft, transcript: 'run.live.md' } }, 'draft'), 'run.live.md', 'while the accurate one runs');
  assert.equal(readKey('call.wav', { transcript: 'call.transcript.md' }, 'final'), 'call.transcript.md', 'done, also when the live one was used');
  assert.equal(readKey('call.wav', undefined, 'final'), 'call.wav', 'nothing to name: the recording');

  const two = (withDraft: boolean) => queuedSources(meeting([
    { name: 'a.wav', recording: { status: 'done', transcript: 'a.transcript.md', transcript_sha256: 'a' } },
    { name: 'b.wav', recording: withDraft ? { status: 'running', draft: { ...draft, transcript: 'b.live.md' } } : { status: 'done', transcript: 'b.transcript.md', transcript_sha256: 'b' } },
  ] as unknown as QueuedMeeting['files']));
  const reading = pickSource(two(true), readKey('b.wav', { draft: { ...draft, transcript: 'b.live.md' } }, 'draft'));
  assert.deepEqual(reading, { key: 'b.live.md', recording: 'b.wav' });
  assert.equal(shownSource(two(true), reading)?.key, 'b.live.md');
  assert.equal(shownSource(two(false), reading)?.key, 'b.transcript.md', 'the draft gone: the same recording, not the first one');
  assert.equal(shownSource(two(false), pickSource(two(false), 'b.transcript.md'))?.key, 'b.transcript.md', 'a search hit (?file=) opens that file');
  assert.equal(shownSource(two(false), null)?.key, 'a.transcript.md', 'nothing picked: the first');
  assert.equal(pickSource(two(false), 'gone.md'), null);
}

assert.equal(transcriptOnItsWay(meeting([{ name: 'a.wav', recording: { status: 'running' } }] as unknown as QueuedMeeting['files'])), true);
assert.equal(transcriptOnItsWay(meeting([{ name: 'a.wav', recording: { status: 'done' } }] as unknown as QueuedMeeting['files'])), false);

const file = [
  '# Transcript: a.wav', '', 'Made on this computer.', '', '```text',
  '[00:00:01 → 00:00:04]', '  Fictional words.', '', '[01:02:03 → 01:02:09]', '  [ten past] in brackets', '```', '',
].join('\n');
assert.deepEqual(transcriptParts(file), [{ time: '00:00:01', text: 'Fictional words.' }, { time: '01:02:03', text: '[ten past] in brackets' }]);
assert.deepEqual(transcriptParts('# Transcript\n\n```text\n\n```\n'), [], 'a transcript with no speech');
assert.deepEqual(transcriptParts('```text\n[00:00:01 → 00:00:04] Speaker 2\n  Fictional words.\n```\n'), [{ time: '00:00:01', speaker: 'Speaker 2', text: 'Fictional words.' }]);
assert.equal(transcriptParts('```text\n[00:00:01 → 00:00:04] Speaker two\n  Fictional.\n```\n'), null, 'anything else after the time is not ours');
assert.equal(transcriptParts('nothing here'), null, 'not a transcript: never reported as no speech');
assert.equal(transcriptParts('```text\nsome other format\n```\n'), null);
assert.equal(transcriptParts('```text\n[00:00:01 → 00:00:02]\n  no end'), null);
assert.deepEqual(transcriptParts('````text\n[08:00:00 → 08:00:02]\n  has ``` inside\n````\n'), [{ time: '08:00:00', text: 'has ``` inside' }], 'a longer fence around backticks');
// A WebVTT copy names its speakers as the file does; a turn without a label has no speaker.
assert.deepEqual(transcriptTurns('# Transcript\n\n```text\n[00:00:01 → 00:00:04] Daniel Okafor\n  Volumes are up.\n  Eight percent.\n\n[00:00:05 → 00:00:06] (no speaker label)\n  Hello.\n```\n'),
  [{ time: '00:00:01', speaker: 'Daniel Okafor', text: 'Volumes are up. Eight percent.' }, { time: '00:00:05', text: 'Hello.' }]);
assert.equal(transcriptTurns('Plain notes, no fence.'), null);

// Moved lines, as the server worked them out: a label left without speech is not offered Remember voice, and a
// suggestion that may rest on a moved line is not offered; for another transcript's hash, neither applies.
const move = { index: 1, start: '00:00:05', text_hash: '0123abcd', from: 'Speaker 2', to: 'Speaker 1' };
const effects = (hash: string) => meeting([{ name: 'a.wav', recording: { status: 'done', transcript: 'a.transcript.md', transcript_sha256: 'b',
  speaker_voices: { transcript_sha256: 'b', voices: [{ label: 'Speaker 1', intervals: [[0, 3]], seconds: 3 }, { label: 'Speaker 2', intervals: [[4, 7]], seconds: 3 }] },
  speaker_suggestions: { transcript_sha256: 'b', model_sha256: 'm', items: [{ label: 'Speaker 1', ref: 'STK-0001', score: 0.9 }, { label: 'Speaker 2', ref: 'STK-0002', score: 0.9 }] },
  speaker_moves: { transcript_sha256: hash, moves: [move], silent: ['Speaker 2'], touched: ['Speaker 2'] } } }] as unknown as QueuedMeeting['files']);
const withMoves = readableTranscript(effects('b'))!;
assert.deepEqual([withMoves.rememberable, withMoves.suggestions?.map((x) => x.label), withMoves.moves], [['Speaker 1'], ['Speaker 1'], [move]], 'moves count, and are given to the page');
const other = readableTranscript(effects('c'))!;
assert.deepEqual([other.rememberable, other.suggestions?.map((x) => x.label), other.moves], [['Speaker 1', 'Speaker 2'], ['Speaker 1', 'Speaker 2'], []], 'not for another transcript');
console.log('transcript reading: ok');
