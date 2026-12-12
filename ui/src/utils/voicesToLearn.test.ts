import assert from 'node:assert/strict';
import { dismissKey, groupVoicesToLearn, voiceToLearnUrls } from './voicesToLearn';
import type { VoiceToLearn } from '@/types';

const sha = (c: string) => c.repeat(64);
const item = (ref: string, meeting: string, date: string, extra: Partial<VoiceToLearn> = {}): VoiceToLearn => ({
  ref, name: ref === 'STK-0001' ? 'Jane Doe' : 'Kim Park', meeting, title: `Fictional ${meeting}`, meeting_date: date,
  source: { kind: 'queue', meeting, file: 'call.wav', transcript_sha256: sha('a') }, label: 'Speaker 1', seconds: 12,
  audio_file: 'call.wav', transcript_file: 'call.transcript.md', ...extra,
});

// One row per person, from their newest meeting, with how many other meetings could teach the same voice.
const items = [
  item('STK-0001', 'MQ-2026-0001', '2026-11-01'),
  item('STK-0002', 'MQ-2026-0003', '2026-11-03'),
  item('STK-0001', 'MQ-2026-0004', '2026-11-04'),
  // Another recording of a meeting already counted: not another meeting.
  item('STK-0001', 'MQ-2026-0004', '2026-11-04', { audio_file: 'second.wav', source: { kind: 'queue', meeting: 'MQ-2026-0004', file: 'second.wav', transcript_sha256: sha('b') } }),
];
const groups = groupVoicesToLearn(items);
assert.deepEqual(groups.map((g) => [g.ref, g.item.meeting, g.others]), [['STK-0001', 'MQ-2026-0004', 1], ['STK-0002', 'MQ-2026-0003', 0]], 'newest meeting first, once per person');
assert.equal(groups[0]!.item.audio_file, 'call.wav', 'the same day keeps the server\'s order');
assert.deepEqual(groupVoicesToLearn([]), []);

// "Not now" hides the person's row, until a newer meeting of theirs comes in.
const dismissed = new Set([dismissKey(groups[0]!.item)]);
assert.deepEqual(groupVoicesToLearn(items, dismissed).map((g) => g.ref), ['STK-0002']);
const newer = [...items, item('STK-0001', 'MQ-2026-0005', '2026-11-05')];
assert.deepEqual(groupVoicesToLearn(newer, dismissed).map((g) => [g.ref, g.item.meeting, g.others]), [['STK-0001', 'MQ-2026-0005', 2], ['STK-0002', 'MQ-2026-0003', 0]]);
// Keyed by the whole source: a transcript made again is a new row.
assert.notEqual(dismissKey(item('STK-0001', 'MQ-2026-0004', '')), dismissKey(item('STK-0001', 'MQ-2026-0004', '', { source: { kind: 'queue', meeting: 'MQ-2026-0004', file: 'call.wav', transcript_sha256: sha('c') } })));

// Where the row reads and listens: a queued transcript by its file; a kept meeting's text through its recording.
assert.deepEqual(voiceToLearnUrls(item('STK-0001', 'MQ-2026-0001', '')), { transcript: '/api/meeting-queue/MQ-2026-0001/transcripts/call.transcript.md', audio: '/api/meetings/MQ-2026-0001/audio/call.wav' });
assert.deepEqual(voiceToLearnUrls({ meeting: 'MQ-2026-0051', audio_file: 'MQ-2026-0051-a b.wav', transcript_file: null }), { transcript: '/api/meetings/MQ-2026-0051/text/MQ-2026-0051-a%20b.wav', audio: '/api/meetings/MQ-2026-0051/audio/MQ-2026-0051-a%20b.wav' });
