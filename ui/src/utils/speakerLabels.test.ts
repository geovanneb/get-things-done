/**
 * Which source a speaker label in a transcript belongs to, and whether clicking it names that speaker there.
 * Run with `npm run test:speaker-labels --workspace=ui`.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { heldNaming, labelTarget, namingLabels, namingSourceKey, queueNaming, textSha256 } from './speakerLabels';
import type { OriginalSpeakers, QueuedMeeting, VersionSpeakers } from '@/types';

const files = (f: unknown[]) => f as QueuedMeeting['files'];
const meeting = (f: unknown[], inDigest = false) => ({ id: 'MQ-2026-0001', in_digest: inDigest, files: files(f) }) as QueuedMeeting;
const sha = (c: string) => c.repeat(64);

// ---- One key per source: every part a write is bound to ---------------------------------------------------------
const a = namingSourceKey({ kind: 'folder', meeting: 'M-1', version: 'v1', recording: 'a.wav', transcript_sha256: sha('a') });
const b = namingSourceKey({ kind: 'folder', meeting: 'M-1', version: 'v1', recording: 'b.wav', transcript_sha256: sha('a') });
assert.notEqual(a, b, 'two recordings sharing one transcript (same hash, same "Speaker 1") are two sources');
assert.notEqual(
  namingSourceKey({ kind: 'queue', meeting: 'MQ-1', file: 'a.wav', transcript_sha256: sha('a') }),
  namingSourceKey({ kind: 'queue', meeting: 'MQ-1', file: 'a.wav', transcript_sha256: sha('b') }),
  'a queue transcript made again at the same file is a new source',
);
assert.notEqual(
  namingSourceKey({ kind: 'folder', meeting: 'M-1', version: 'v1', transcript_sha256: sha('a') }),
  namingSourceKey({ kind: 'folder', meeting: 'M-1', version: 'v2', transcript_sha256: sha('a') }),
  'a version is its own source',
);
assert.equal(a, namingSourceKey({ kind: 'folder', meeting: 'M-1', version: 'v1', recording: 'a.wav', transcript_sha256: sha('a') }), 'the same source, the same key');

// ---- Whether a label names, or is only read ---------------------------------------------------------------------
const writable = { labels: ['Speaker 1', 'Speaker 3'], editable: true, verified: true };
assert.equal(labelTarget('Speaker 3', writable), 'name', 'a label of the source names that speaker');
assert.equal(labelTarget('Speaker 2', writable), 'read', 'a label the source does not list is only read');
assert.equal(labelTarget('Kim Park', writable), 'read', 'a name an imported file gave a speaker is only read');
assert.equal(labelTarget('Speaker 3', { ...writable, editable: false }), 'read', 'read-only source (in a digest, deleted): plain text');
assert.equal(labelTarget('Speaker 3', { ...writable, verified: false }), 'read', 'a text that is not the source\'s transcript names nothing');
assert.equal(labelTarget('Speaker 3', null), 'read', 'no source (a live draft, notes, an old layout): plain text');
assert.equal(labelTarget(undefined, writable), 'read', 'a line without a speaker');

// ---- The labels to name --------------------------------------------------------------------------------------------
assert.deepEqual(namingLabels(['Speaker 1'], ['Speaker 1', 'Speaker 2'], false), ['Speaker 1'], 'the server\'s list wins');
assert.deepEqual(namingLabels(undefined, ['Speaker 2', 'Speaker 1', 'Speaker 2'], true), ['Speaker 2', 'Speaker 1'], 'else the verified text\'s, once each');
assert.deepEqual(namingLabels(undefined, ['Speaker 1'], false), [], 'an unverified text gives none');

// ---- A queued meeting --------------------------------------------------------------------------------------------
const done = { name: 'a.wav', recording: { status: 'done', transcript: 'a.transcript.md', transcript_sha256: sha('b'), speaker_names: { transcript_sha256: sha('b'), names: [] } } };
const live = { name: 'b.wav', recording: { status: 'running', draft: { transcript: 'b.live.md', transcript_sha256: sha('c') } } };
const q = queueNaming(meeting([done, live, { name: 'notes.txt' }]), 'a.wav');
assert.deepEqual(q?.source, { kind: 'queue', meeting: 'MQ-2026-0001', file: 'a.wav', transcript_sha256: sha('b') }, 'the recording and the hash of its final transcript');
assert.equal(q?.editable, true);
assert.equal(queueNaming(meeting([done], true), 'a.wav')?.editable, false, 'in a digest: only read');
assert.equal(queueNaming(meeting([done, live]), 'b.wav'), null, 'a live draft: only read');
assert.equal(queueNaming(meeting([done, { name: 'notes.txt' }]), 'notes.txt'), null, 'notes: only read');

// ---- A reviewed meeting ------------------------------------------------------------------------------------------
const label = (l: string) => ({ label: l, seconds: 10, can_remember: true });
const version = { recording: 'a.wav', transcript: 't.md', transcript_sha256: sha('d'), labels: [label('Speaker 1')], names: [], suggestions: [], model_sha256: null, audio_kept: true } as VersionSpeakers;
const original = { recording: 'a.wav', file: 'a.wav', audio: null, transcript: 't.md', transcript_sha256: sha('e'), labels: [label('Speaker 2')], names: [], audio_kept: false, timings: false, shown: true } as OriginalSpeakers;
assert.deepEqual(heldNaming({ meeting: 'M-1', deleted: false, version: { id: 'v2', speakers: version }, original: null }),
  { kind: 'version', source: { kind: 'folder', meeting: 'M-1', version: 'v2', transcript_sha256: sha('d') }, editable: true, labels: ['Speaker 1'] }, 'a version: version and hash');
assert.deepEqual(heldNaming({ meeting: 'M-1', deleted: false, version: null, original }),
  { kind: 'original', source: { kind: 'folder', meeting: 'M-1', version: 'v1', recording: 'a.wav', transcript_sha256: sha('e') }, editable: true, labels: ['Speaker 2'] }, 'the original: v1, the recording as queued and the hash');
assert.equal(heldNaming({ meeting: 'M-1', deleted: true, version: null, original })?.editable, false, 'a deleted meeting: only read');
assert.equal(heldNaming({ meeting: 'M-1', deleted: false, version: null, original: null }), null, 'no folder (an older layout): only read');

// ---- The hash a source is bound to -------------------------------------------------------------------------------
const text = '```text\n[00:00:01 → 00:00:04] Speaker 1\n  Fictional words, é.\n```\n';
void textSha256(text).then((hex) => {
  assert.equal(hex, createHash('sha256').update(text, 'utf8').digest('hex'), 'the SHA-256 of the text as UTF-8');
  console.log('speaker labels: all checks passed');
});
