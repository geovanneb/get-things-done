import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import { createHash } from 'node:crypto';
import { ContextUpdateService } from '../src/services/contextUpdateService';
import { analysisExpectation, MeetingDigestService } from '../src/services/meetingDigestService';
import { MeetingHistoryService } from '../src/services/meetingHistoryService';
import { SystemCleanupService } from '../src/services/systemCleanupService';
import { readFolder, writeManifest, type FolderManifest } from '../src/services/meetingFolder';
import { requestTranscription } from '../src/services/meetingVersions';
import { TranscriptionModelService } from '../src/services/transcriptionModels';
import { VoiceprintService } from '../src/services/voiceprints/service';
import { VoiceprintStore } from '../src/services/voiceprints/store';
import { diskReader, markRevoked, roomFor, voiceClock, voiceRecordingLimits } from '../src/services/voiceRetention';
import { retiredAudio, sweepVoiceRecordings } from '../src/services/voiceRecordings';
import { MentionService } from '../src/services/mentionService';
import { parseMarkdown, stringifyMarkdown } from '../src/utils/markdown';
import type { TranscriptionEngine } from '../src/services/transcription/engine';
import type { StakeholderService } from '../src/services/stakeholderService';

/**
 * Recordings kept for a while to remember voices after review (voiceRetention.ts, voiceRecordings.ts): decided when
 * the digest is made, carried with their deadline into the meeting's folder, usable until then, and removed when their
 * time is up, when the user removes them, or when keeping them is turned off. Fictional data and a controlled clock.
 */

const DIGEST_AT = new Date('2026-11-03T18:00:00.000Z');
const UNTIL = '2026-11-17T18:00:00.000Z';
const updates = new ContextUpdateService();
const history = new MeetingHistoryService();
const sha = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');
const TEXT = '[00:00:00 → 00:00:05] Speaker 1\n  Fictional words.\n\n[00:00:05 → 00:00:09] Speaker 2\n  More fictional words.\n';

function silentWav(seconds: number): Buffer {
  const data = Buffer.alloc(16000 * 2 * seconds);
  const head = Buffer.alloc(44);
  head.write('RIFF', 0, 'ascii'); head.writeUInt32LE(36 + data.length, 4); head.write('WAVE', 8, 'ascii');
  head.write('fmt ', 12, 'ascii'); head.writeUInt32LE(16, 16); head.writeUInt16LE(1, 20); head.writeUInt16LE(1, 22);
  head.writeUInt32LE(16000, 24); head.writeUInt32LE(32000, 28); head.writeUInt16LE(2, 32); head.writeUInt16LE(16, 34);
  head.write('data', 36, 'ascii'); head.writeUInt32LE(data.length, 40);
  return Buffer.concat([head, data]);
}

type T = { after: (fn: () => Promise<void> | void) => void };

/** A workspace where Recognize known voices is on, Keep recordings off, and recordings are kept 14 days for voices. */
async function workspace(t: T, settings: Record<string, unknown> = {}): Promise<{ ws: string; clock: { at: Date } }> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'gtd-voice-keep-'));
  const previous = { ws: process.env.ESB_WORKSPACE_PATH, models: process.env.ESB_MODELS_PATH, prints: process.env.ESB_VOICEPRINTS_PATH };
  const limits = { ...voiceRecordingLimits };
  // A roomy fictional disk, whatever the computer running the tests has free; the low-disk tests set their own.
  const read = diskReader.read;
  diskReader.read = async () => ({ free: 400 * 1024 ** 3, total: 1000 * 1024 ** 3 });
  const clock = { at: new Date('2026-11-04T09:00:00.000Z') };
  const now = voiceClock.now;
  voiceClock.now = () => clock.at;
  process.env.ESB_WORKSPACE_PATH = dir;
  process.env.ESB_MODELS_PATH = path.join(dir, '.models');
  process.env.ESB_VOICEPRINTS_PATH = path.join(dir, '.voiceprints');
  t.after(async () => {
    voiceClock.now = now;
    diskReader.read = read;
    Object.assign(voiceRecordingLimits, limits);
    for (const [key, value] of [['ESB_WORKSPACE_PATH', previous.ws], ['ESB_MODELS_PATH', previous.models], ['ESB_VOICEPRINTS_PATH', previous.prints]] as const) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    await fsp.rm(dir, { recursive: true, force: true });
  });
  for (const d of ['tasks/active', 'tasks/archive', 'context-updates', '.situation-board/routines', '.situation-board/trash', '.models', 'stakeholders/people']) {
    await fsp.mkdir(path.join(dir, d), { recursive: true });
  }
  await fsp.writeFile(path.join(dir, '.models', 'settings.json'), JSON.stringify({ keep_recordings: false, speakers: true, recognize_voices: true, keep_recordings_for_voices: 14, ...settings }));
  await fsp.writeFile(path.join(dir, 'stakeholders', 'people', 'STK-0002.md'), stringifyMarkdown('', { id: 'STK-0002', name: 'Kim Park', type: 'person', role: 'Fictional role', organization: 'Fictional Co' }));
  await new SystemCleanupService().update({ meetings: { keep_text: true } });
  return { ws: dir, clock };
}

/** One meeting queued with a transcribed recording whose Speaker 1 the user named Kim Park, digested. */
async function digested(ws: string, one = false) {
  const queue = new MeetingDigestService();
  const m = await queue.createMeeting({ title: 'Fictional design review', meeting_date: '2026-11-03' });
  const audio = silentWav(2);
  await queue.addFile(m.id, 'a.wav', audio);
  await queue.addFile(m.id, 'a.transcript.md', Buffer.from(TEXT));
  await queue.withQueue(async () => {
    const meeting = await queue.loadMeeting(m.id);
    const entry = meeting.files.find((f) => f.name === 'a.wav')!;
    const textSha = sha(TEXT);
    entry.recording = {
      status: 'done', transcript: 'a.transcript.md', transcript_sha256: textSha, seconds: 9,
      speaker_names: { transcript_sha256: textSha, names: [{ label: 'Speaker 1', name: 'Kim Park', ref: 'STK-0002' }] },
      speaker_voices: { transcript_sha256: textSha, voices: [{ label: 'Speaker 1', intervals: [[0.2, 0.9]], seconds: 0.7 }, { label: 'Speaker 2', intervals: [], seconds: 0 }] },
    };
    await queue.saveMeeting(meeting);
  });
  await queue.queue(m.id);
  const run = one ? await queue.runNow(DIGEST_AT, { meeting: m.id, workspace: ws, expect_analysis: analysisExpectation(await queue.readSettings()) }) : await queue.runNow(DIGEST_AT);
  assert.equal(run.status, 'ok', run.message);
  return { id: m.id, updateId: run.context_update!, audio, file: `${m.id}-a.wav`, message: run.message };
}

/** The digest reviewed: its record confirmed, and the update done. */
async function reviewed(ws: string, updateId: string, id: string): Promise<void> {
  const file = path.join(ws, 'context-updates', updateId, 'update.md');
  const parsed = parseMarkdown(await fsp.readFile(file, 'utf-8'));
  Object.assign(parsed.data as Record<string, unknown>, {
    status: 'in_review',
    meeting_records: [{ id: 'M-01', title: 'Fictional design review', meeting_date: '2026-11-03', meeting: id, source: `${id}-a.transcript.md`, attendees: [{ name: 'Kim Park' }], decisions: ['Fictional decision'] }],
  });
  await fsp.writeFile(file, stringifyMarkdown(parsed.content, parsed.data));
  const revision = (await updates.get(updateId)).meeting_records[0]!.revision;
  await updates.saveMeetingRecords(updateId, { 'M-01': { confirmation: 'confirmed', revision } });
  await updates.close(updateId);
}

const exists = (file: string) => fsp.lstat(file).then(() => true, () => false);
const manifest = async (ws: string, id: string): Promise<FolderManifest> => {
  const folder = await readFolder(ws, id);
  assert.equal(folder.state, 'ok');
  return (folder as { manifest: FolderManifest }).manifest;
};
const onDisk = async (ws: string, id: string) => JSON.parse(await fsp.readFile(path.join(ws, 'meetings', id, 'meeting.json'), 'utf-8')) as FolderManifest;

function voices(ws: string) {
  const models = {
    readSettings: async () => ({ model: 'whisper-large-v3-turbo', language: 'auto', speakers: true, recognize_voices: true }),
    installedPath: async () => '/fictional/models',
  } as unknown as TranscriptionModelService;
  const engine = { embed: async (_wav: string, intervals: unknown[]) => intervals.map(() => Array.from({ length: 64 }, (_, i) => (i === 1 ? 1 : 0))) } as unknown as TranscriptionEngine;
  const stakeholders = { listStakeholders: async () => [{ id: 'STK-0002', name: 'Kim Park' }] } as unknown as StakeholderService;
  const store = new VoiceprintStore();
  return { store, service: new VoiceprintService(store, engine, models, new MeetingDigestService(), stakeholders, () => ws) };
}
const source = (id: string) => ({ kind: 'folder' as const, meeting: id, version: 'v1', recording: 'a.wav', transcript_sha256: sha(TEXT) });

test('kept for voices: the digest takes the recording with its deadline, the reviewed meeting keeps it, and Listen, Remember voice and Transcribe again work', async (t) => {
  const { ws } = await workspace(t);
  const { id, updateId, audio, file } = await digested(ws);
  const update = await updates.get(updateId);
  const r = update.digest_meetings[0]!.recordings![0]!;
  assert.deepEqual([r.file, r.audio_until, r.audio_since], [file, UNTIL, DIGEST_AT.toISOString()], 'decided when the digest was made, from when it left the queue');
  assert.equal(update.keep_recordings, false, 'not kept for good');
  assert.deepEqual(update.digest_meetings[0]!.files.map((f) => f.file), [`${id}-a.transcript.md`], 'never one of the update\'s kept files');
  assert.ok(await exists(path.join(ws, 'context-updates', updateId, 'materials', file)));
  assert.equal(await exists(path.join(ws, '.situation-board', 'meeting-queue', id)), false, 'the queue copy is gone');

  await reviewed(ws, updateId, id);
  const m = await manifest(ws, id);
  assert.deepEqual(m.audio, [{ name: file, sha256: sha(audio), until: UNTIL, since: DIGEST_AT.toISOString() }], 'the folder keeps its deadline');
  assert.equal(await exists(path.join(ws, 'context-updates', updateId, 'materials', file)), false, 'not left in materials/');
  const v1 = m.versions.find((v) => v.id === 'v1')!;
  assert.deepEqual(v1.originals![0]!.voices.map((v) => v.label), ['Speaker 1', 'Speaker 2'], 'its clean stretches came along');

  const detail = await history.detail(id);
  const rec = detail.sources.find((s) => s.kind === 'recording')!;
  assert.deepEqual([rec.playable, rec.retranscribable], [true, true]);
  assert.deepEqual(detail.voice_recordings, [{ file, name: 'a.wav', until: UNTIL, removed_at: null, why: null }]);
  assert.equal(detail.voice_recordings_removable, true);
  assert.ok((await history.audio(id, file)).endsWith(file));
  const { store, service } = voices(ws);
  await service.remember({ source: source(id), label: 'Speaker 1', consent: true, consent_ref: 'STK-0002' });
  assert.equal((await store.read(ws, 'STK-0002'))!.samples.length, 1);
  await requestTranscription(ws, id, { file, transcript: `${id}-a.transcript.md`, model: 'whisper-large-v3-turbo', language: 'auto', speakers: true });
  assert.equal((await manifest(ws, id)).transcribe?.status, 'pending');
});

test('one chosen meeting is kept the same way', async (t) => {
  const { ws } = await workspace(t);
  const { updateId } = await digested(ws, true);
  assert.equal((await updates.get(updateId)).digest_meetings[0]!.recordings![0]!.audio_until, UNTIL);
});

test('not chosen, or Recognize known voices off: the recording leaves with the queue as before', async (t) => {
  for (const settings of [{ keep_recordings_for_voices: 0 }, { keep_recordings_for_voices: null }, { recognize_voices: false }]) {
    const { ws } = await workspace(t, settings);
    const { updateId } = await digested(ws);
    const r = (await updates.get(updateId)).digest_meetings[0]!.recordings![0]!;
    assert.deepEqual([r.file, r.audio_until], [null, undefined], JSON.stringify(settings));
  }
});

test('meeting text not kept: no recording is kept for voices, since naming after review needs the transcript', async (t) => {
  const { ws } = await workspace(t);
  await new SystemCleanupService().update({ meetings: { keep_text: false } });
  const { updateId } = await digested(ws);
  assert.equal((await updates.get(updateId)).digest_meetings[0]!.recordings![0]!.file, null);
});

test('time up before the review: unusable at once, removed from the digest\'s files, and the folder is written without it; names stay', async (t) => {
  const { ws, clock } = await workspace(t);
  const { id, updateId, file } = await digested(ws);
  clock.at = new Date('2026-11-18T09:00:00.000Z');
  await assert.rejects(updates.materialPath(updateId, file), /no longer kept/, 'unusable before its file is removed');
  assert.ok(await exists(path.join(ws, 'context-updates', updateId, 'materials', file)));
  assert.equal(await sweepVoiceRecordings(ws), 1);
  assert.equal(await exists(path.join(ws, 'context-updates', updateId, 'materials', file)), false);
  await reviewed(ws, updateId, id);
  const m = await manifest(ws, id);
  assert.deepEqual(m.audio, []);
  assert.deepEqual(m.versions[0]!.originals![0]!.names!.map((n) => n.name), ['Kim Park'], 'names stay');
  const detail = await history.detail(id);
  assert.equal(detail.sources.find((s) => s.kind === 'recording')!.playable, false);
  assert.deepEqual(detail.voice_recordings.map((v) => [v.until, v.why]), [[null, 'expired']]);
});

test('time up after the review, without the meeting being opened: Listen, Remember voice and Transcribe again stop, a waiting transcription is stopped, and the file goes; names and remembered voices stay', async (t) => {
  const { ws, clock } = await workspace(t);
  const { id, updateId, file } = await digested(ws);
  await reviewed(ws, updateId, id);
  const { store, service } = voices(ws);
  await service.remember({ source: source(id), label: 'Speaker 1', consent: true, consent_ref: 'STK-0002' });
  await requestTranscription(ws, id, { file, transcript: `${id}-a.transcript.md`, model: 'whisper-large-v3-turbo', language: 'auto', speakers: true });
  const kept = path.join(ws, 'meetings', id, 'audio', file);
  clock.at = new Date(Date.parse(UNTIL) + 1000);
  // Before anything is removed: nothing can use it.
  assert.ok(await exists(kept));
  await assert.rejects(history.audio(id, file), /no longer kept/);
  await assert.rejects(history.file(id, file), /no longer kept/);
  await assert.rejects(service.remember({ source: source(id), label: 'Speaker 1' }), /not kept/);
  await assert.rejects(requestTranscription(ws, id, { file, transcript: `${id}-a.transcript.md`, model: 'whisper-large-v3-turbo', language: 'auto', speakers: true }), /No such recording/);
  assert.equal((await manifest(ws, id)).transcribe, undefined, 'the waiting transcription no longer counts');
  // The regular check removes it.
  assert.equal(await sweepVoiceRecordings(ws), 1);
  assert.equal(await exists(kept), false);
  const saved = await onDisk(ws, id);
  assert.deepEqual([saved.audio, saved.transcribe, saved.audio_removed], [[], undefined, [{ name: file, sha256: saved.audio_removed![0]!.sha256, at: UNTIL, why: 'expired' }]]);
  assert.deepEqual(saved.versions[0]!.originals![0]!.names!.map((n) => n.name), ['Kim Park']);
  assert.equal((await store.read(ws, 'STK-0002'))!.samples.length, 1, 'a remembered voice stays');
  const detail = await history.detail(id);
  assert.deepEqual(detail.voice_recordings, [{ file, name: 'a.wav', until: null, removed_at: UNTIL, why: 'expired' }]);
  assert.equal(detail.voice_recordings_removable, false);
  assert.deepEqual(detail.sources.filter((s) => s.kind === 'recording').map((s) => [s.playable, s.retranscribable]), [[false, false]]);
  assert.equal(await sweepVoiceRecordings(ws), 0, 'done once');
});

test('naming every speaker does not end the time early; Remove now does, and keeps the names and remembered voices', async (t) => {
  const { ws } = await workspace(t);
  const { id, updateId, file } = await digested(ws);
  await reviewed(ws, updateId, id);
  await history.nameOriginalSpeakers(id, 'v1', { recording: 'a.wav', transcript_sha256: sha(TEXT) }, { 'Speaker 2': { name: 'Visitor' } });
  const { store, service } = voices(ws);
  await service.remember({ source: source(id), label: 'Speaker 1', consent: true, consent_ref: 'STK-0002' });
  assert.equal((await history.detail(id)).voice_recordings[0]!.until, UNTIL, 'still kept after everyone is named and remembered');
  const detail = await history.removeVoiceRecordings(id).then(() => history.detail(id));
  assert.equal(await exists(path.join(ws, 'meetings', id, 'audio', file)), false);
  assert.deepEqual(detail.voice_recordings.map((v) => [v.until, v.why]), [[null, 'removed']]);
  assert.deepEqual((await manifest(ws, id)).versions[0]!.originals![0]!.names!.map((n) => n.name), ['Kim Park', 'Visitor']);
  assert.equal((await store.read(ws, 'STK-0002'))!.samples.length, 1);
  await assert.rejects(history.removeVoiceRecordings(id), /no recording kept/);
});

test('turning Recognize known voices off ends every recording kept for voices at once; turning it on again does not bring them back', async (t) => {
  const { ws, clock } = await workspace(t);
  const { id, updateId, file } = await digested(ws);
  await reviewed(ws, updateId, id);
  const models = new TranscriptionModelService();
  await models.updateSettings({ recognize_voices: false }, clock.at);
  assert.equal((await history.detail(id)).sources.find((s) => s.kind === 'recording')!.playable, false, 'unusable before the file goes');
  await sweepVoiceRecordings(ws);
  assert.equal(await exists(path.join(ws, 'meetings', id, 'audio', file)), false);
  clock.at = new Date('2026-11-05T09:00:00.000Z');
  await models.updateSettings({ recognize_voices: true }, clock.at);
  assert.deepEqual((await manifest(ws, id)).audio, []);
  assert.deepEqual((await history.detail(id)).voice_recordings.map((v) => v.why), ['revoked']);
  // Saying no to the choice stops it the same way, and a later digest keeps nothing.
  await models.updateSettings({ keep_recordings_for_voices: 0 }, clock.at);
  assert.equal((await models.readSettings()).voice_recordings_revoked_at, clock.at.toISOString());
});

test('turning keeping off also ends a recording still waiting in a digest, and one in the trash', async (t) => {
  const { ws, clock } = await workspace(t);
  const first = await digested(ws);
  await reviewed(ws, first.updateId, first.id);
  await history.remove(first.id);
  const second = await digested(ws);
  await new TranscriptionModelService().updateSettings({ keep_recordings_for_voices: 0 }, clock.at);
  assert.equal(await sweepVoiceRecordings(ws), 2);
  assert.equal(await exists(path.join(ws, 'context-updates', second.updateId, 'materials', second.file)), false);
  const trash = path.join(ws, '.situation-board', 'trash');
  const entry = (await fsp.readdir(trash)).find((n) => n.endsWith(first.id))!;
  assert.deepEqual(await fsp.readdir(path.join(trash, entry, 'audio')), []);
});

test('a removal cut short between recording it and removing the file is finished after a restart', async (t) => {
  const { ws, clock } = await workspace(t);
  const { id, updateId, file } = await digested(ws);
  await reviewed(ws, updateId, id);
  clock.at = new Date('2026-11-20T09:00:00.000Z');
  // Another write of meeting.json records it as going (as read), then the dashboard stops before the file is removed.
  const folder = await readFolder(ws, id);
  assert.equal(folder.state, 'ok');
  await writeManifest(folder as Extract<typeof folder, { state: 'ok' }>, (folder as { manifest: FolderManifest }).manifest);
  const saved = await onDisk(ws, id);
  assert.deepEqual([saved.audio, saved.audio_removed?.[0]?.pending], [[], true], 'the record that it goes is written first');
  assert.ok(await exists(path.join(ws, 'meetings', id, 'audio', file)));
  // Even with the clock set back (or the deadline otherwise in doubt), it stays gone.
  clock.at = new Date('2026-11-04T09:00:00.000Z');
  assert.equal((await history.detail(id)).sources.find((s) => s.kind === 'recording')!.playable, false);
  assert.equal(await sweepVoiceRecordings(ws), 1, 'the next start finishes it');
  assert.equal(await exists(path.join(ws, 'meetings', id, 'audio', file)), false);
  assert.equal((await onDisk(ws, id)).audio_removed![0]!.pending, undefined);
});

test('no room: the digest goes on with the transcript, and says which recording was not kept', async (t) => {
  const { ws } = await workspace(t);
  voiceRecordingLimits.maxBytes = 1000;
  const { id, updateId, message } = await digested(ws);
  assert.match(message, new RegExp(`${id}/a.wav was not kept to remember voices: there was not enough room`));
  const r = (await updates.get(updateId)).digest_meetings[0]!.recordings![0]!;
  assert.deepEqual([r.file, r.audio_until, r.audio_not_kept], [null, undefined, 'no_room']);
  assert.ok(await exists(path.join(ws, 'context-updates', updateId, 'materials', `${id}-a.transcript.md`)));
  await reviewed(ws, updateId, id);
  assert.match((await history.detail(id)).sources.find((s) => s.kind === 'recording')!.missing!, /not enough room/);
});

test('a small disk with little free space refuses it too, well below the total limit', async (t) => {
  const { ws } = await workspace(t);
  diskReader.read = async () => ({ free: 1.99 * 1024 ** 3, total: 32 * 1024 ** 3 });
  const { id, updateId, message } = await digested(ws);
  assert.match(message, new RegExp(`${id}/a.wav was not kept to remember voices`));
  assert.equal((await updates.get(updateId)).digest_meetings[0]!.recordings![0]!.audio_not_kept, 'no_room');
});

test('an update that keeps its files: the folder has its own copy with the deadline, and the recording does not stay with the kept files', async (t) => {
  const { ws, clock } = await workspace(t);
  const { id, updateId, file } = await digested(ws);
  await updates.keepMaterials(updateId, true);
  await reviewed(ws, updateId, id);
  const materials = path.join(ws, 'context-updates', updateId, 'materials');
  assert.equal(await exists(path.join(materials, file)), false, 'not kept with the update\'s files');
  assert.ok(await exists(path.join(materials, `${id}-a.transcript.md`)), 'its other files are kept');
  assert.equal((await manifest(ws, id)).audio[0]!.until, UNTIL);
  clock.at = new Date('2026-12-01T09:00:00.000Z');
  await sweepVoiceRecordings(ws);
  assert.equal(await exists(path.join(ws, 'meetings', id, 'audio', file)), false);
  assert.ok(await exists(path.join(materials, `${id}-a.transcript.md`)));
});

test('the deadline survives the trash and a restore, and holds in the trash', async (t) => {
  const { ws, clock } = await workspace(t);
  const { id, updateId, file } = await digested(ws);
  await reviewed(ws, updateId, id);
  await history.remove(id);
  await history.restore(id);
  assert.deepEqual((await manifest(ws, id)).audio.map((a) => a.until), [UNTIL], 'restored with its own deadline');
  await history.remove(id);
  clock.at = new Date('2026-11-25T09:00:00.000Z');
  assert.equal(await sweepVoiceRecordings(ws), 1, 'removed while in the trash');
  await history.restore(id);
  const m = await manifest(ws, id);
  assert.deepEqual([m.audio, m.audio_removed!.map((r) => r.why)], [[], ['expired']], 'restored without it');
  assert.deepEqual(m.versions[0]!.originals![0]!.names!.map((n) => n.name), ['Kim Park'], 'the names are back');
  assert.equal(await exists(path.join(ws, 'meetings', id, 'audio', file)), false);
});

test('Keep recordings on keeps for good, with no deadline', async (t) => {
  const { ws, clock } = await workspace(t, { keep_recordings: true });
  const { id, updateId, file } = await digested(ws);
  assert.equal((await updates.get(updateId)).digest_meetings[0]!.recordings![0]!.audio_until, undefined);
  await reviewed(ws, updateId, id);
  clock.at = new Date('2027-06-01T09:00:00.000Z');
  await sweepVoiceRecordings(ws);
  assert.deepEqual((await manifest(ws, id)).audio.map((a) => [a.name, a.until]), [[file, undefined]]);
});

// ---- Review fixes -----------------------------------------------------------------------------------------------

test('every file route refuses a recording that is no longer kept while its bytes are still there; the transcript stays readable', async (t) => {
  const { ws, clock } = await workspace(t);
  const { id, updateId, file } = await digested(ws);
  const inMaterials = path.join(ws, 'context-updates', updateId, 'materials', file);
  clock.at = new Date(Date.parse(UNTIL) + 1000);
  assert.ok(await exists(inMaterials));
  assert.equal(await retiredAudio(ws, inMaterials), true, 'the workspace file route');
  assert.equal(await new MentionService().resolve(`/context-updates/${updateId}/materials/${file}`), null, 'an @-mention, and so a task package');
  assert.equal((await updates.get(updateId)).material_files.some((f) => f.name === file), false, 'not listed');
  await assert.rejects(updates.materialPath(updateId, file.toUpperCase()), /no longer kept|not found/i, 'whatever the spelling');
  const transcript = path.join(ws, 'context-updates', updateId, 'materials', `${id}-a.transcript.md`);
  assert.equal(await retiredAudio(ws, transcript), false);
  assert.ok(await new MentionService().resolve(`/context-updates/${updateId}/materials/${id}-a.transcript.md`));
  // In the folder too, after review.
  clock.at = new Date('2026-11-04T09:00:00.000Z');
  await reviewed(ws, updateId, id);
  const kept = path.join(ws, 'meetings', id, 'audio', file);
  assert.equal(await retiredAudio(ws, kept), false, 'served while it is kept');
  clock.at = new Date(Date.parse(UNTIL) + 1000);
  assert.ok(await exists(kept));
  assert.equal(await retiredAudio(ws, kept), true);
});

test('only the very recording is removed: a file replaced under its name stays, and one that cannot be read stays pending', async (t) => {
  const { ws, clock } = await workspace(t);
  const { id, updateId, file } = await digested(ws);
  await reviewed(ws, updateId, id);
  const kept = path.join(ws, 'meetings', id, 'audio', file);
  await fsp.writeFile(kept, 'a fictional file the user put here');
  clock.at = new Date(Date.parse(UNTIL) + 1000);
  await sweepVoiceRecordings(ws);
  assert.equal(await fsp.readFile(kept, 'utf-8'), 'a fictional file the user put here', 'not removed');
  assert.deepEqual((await onDisk(ws, id)).audio_removed!.map((r) => [r.pending, r.changed]), [[undefined, true]], 'settled, and reported');

  const second = await workspace(t);
  const other = await digested(second.ws);
  await reviewed(second.ws, other.updateId, other.id);
  second.clock.at = new Date(Date.parse(UNTIL) + 1000);
  const audioDir = path.join(second.ws, 'meetings', other.id, 'audio');
  await fsp.chmod(audioDir, 0o000);
  try {
    await sweepVoiceRecordings(second.ws);
  } finally {
    await fsp.chmod(audioDir, 0o755);
  }
  assert.equal((await onDisk(second.ws, other.id)).audio_removed![0]!.pending, true, 'an error is not taken for absence');
  assert.ok(await exists(path.join(audioDir, other.file)));
  await sweepVoiceRecordings(second.ws);
  assert.equal(await exists(path.join(audioDir, other.file)), false);
});

test('a file replaced in an update\'s materials under the name of a recording kept for voices stays', async (t) => {
  const { ws, clock } = await workspace(t);
  const { updateId, file } = await digested(ws);
  const inMaterials = path.join(ws, 'context-updates', updateId, 'materials', file);
  await fsp.writeFile(inMaterials, 'a fictional replacement');
  clock.at = new Date(Date.parse(UNTIL) + 1000);
  await sweepVoiceRecordings(ws);
  assert.equal(await fsp.readFile(inMaterials, 'utf-8'), 'a fictional replacement');
});

/** Makes the next release of a digest stop, as a dashboard that stops right after the digest was published. */
function crashBeforeRelease(): void {
  const proto = MeetingDigestService.prototype as unknown as { release: (...args: unknown[]) => Promise<unknown> };
  const release = proto.release;
  proto.release = async function () { proto.release = release; throw new Error('Fictional stop'); };
}

/** A meeting queued with a transcribed recording, put into a digest by a dashboard that stops right after publishing it. */
async function publishedThenStopped(ws: string) {
  crashBeforeRelease();
  const queue = new MeetingDigestService();
  const m = await queue.createMeeting({ title: 'Fictional sync', meeting_date: '2026-11-03' });
  await queue.addFile(m.id, 'a.wav', silentWav(2));
  await queue.addFile(m.id, 'a.transcript.md', Buffer.from(TEXT));
  await queue.withQueue(async () => {
    const meeting = await queue.loadMeeting(m.id);
    meeting.files.find((f) => f.name === 'a.wav')!.recording = { status: 'done', transcript: 'a.transcript.md', transcript_sha256: sha(TEXT), seconds: 9 };
    await queue.saveMeeting(meeting);
  });
  await queue.queue(m.id);
  assert.equal((await queue.runNow(DIGEST_AT)).status, 'error');
  const updateId = (await updates.list())[0]!.id;
  return { queue, queued: path.join(ws, 'context-updates', 'meeting-queue', m.id), copy: path.join(ws, 'context-updates', updateId, 'materials', `${m.id}-a.wav`) };
}

test('the queue copy goes only once the digest holds the recording kept for voices', async (t) => {
  const { ws } = await workspace(t);
  const { queue, queued, copy } = await publishedThenStopped(ws);
  await fsp.rm(copy);
  await queue.runNow(DIGEST_AT);
  assert.ok(await exists(queued), 'the last good copy stays in the queue');
});

test('keeping stopped before the release: the transcript is enough, and the meeting leaves the queue', async (t) => {
  const { ws } = await workspace(t);
  const { queue, queued, copy } = await publishedThenStopped(ws);
  await new TranscriptionModelService().updateSettings({ keep_recordings_for_voices: 0 }, new Date('2026-11-04T10:00:00.000Z'));
  await fsp.rm(copy);
  await queue.runNow(DIGEST_AT);
  assert.equal(await exists(queued), false);
});

test('an install cut short leaves no copy behind: the next cleanup removes it, Remove now takes every copy, and drafts go', async (t) => {
  const { ws } = await workspace(t);
  const { id, updateId, file, audio } = await digested(ws);
  await updates.keepMaterials(updateId, true);
  await reviewed(ws, updateId, id);
  const inMaterials = path.join(ws, 'context-updates', updateId, 'materials', file);
  // As if the dashboard stopped after the folder was written, before the copy in materials/ went.
  await fsp.writeFile(inMaterials, audio);
  await updates.get(updateId);
  assert.equal(await exists(inMaterials), false, 'a retry removes the leftover');
  await fsp.writeFile(inMaterials, audio);
  await history.removeVoiceRecordings(id);
  assert.equal(await exists(inMaterials), false, 'Remove now takes the copy in materials/ too');
  assert.equal(await exists(path.join(ws, 'meetings', id, 'audio', file)), false);
  await assert.rejects(updates.materialPath(updateId, file));
  // A folder draft a crash left behind, holding a recording.
  const draft = path.join(ws, 'meetings', `.${id}.00000000-0000-4000-8000-000000000000.draft`);
  await fsp.mkdir(path.join(draft, 'audio'), { recursive: true });
  await fsp.writeFile(path.join(draft, 'audio', file), audio);
  assert.equal(await retiredAudio(ws, path.join(draft, 'audio', file)), true, 'never served');
  const old = new Date(Date.now() - 60 * 60 * 1000);
  await fsp.utimes(draft, old, old);
  await sweepVoiceRecordings(ws);
  assert.equal(await exists(draft), false);
});

test('a restore removes a recording whose time ran out in the trash before the meeting is shown again', async (t) => {
  const { ws, clock } = await workspace(t);
  const { id, updateId, file } = await digested(ws);
  await reviewed(ws, updateId, id);
  await history.remove(id);
  clock.at = new Date(Date.parse(UNTIL) + 1000);
  await history.restore(id);
  assert.equal(await exists(path.join(ws, 'meetings', id, 'audio', file)), false);
});

test('a sweep works on its own workspace only, whichever workspace is open meanwhile', async (t) => {
  const a = await workspace(t);
  const { updateId, file } = await digested(a.ws);
  // Another workspace with the same fictional ids is open while the sweep of the first runs.
  const b = await fsp.mkdtemp(path.join(os.tmpdir(), 'gtd-voice-other-'));
  t.after(() => fsp.rm(b, { recursive: true, force: true }));
  await fsp.cp(a.ws, b, { recursive: true });
  // The same ids, but there its recording is kept longer: read from the wrong workspace, nothing would go.
  const other = path.join(b, 'context-updates', updateId, 'update.md');
  await fsp.writeFile(other, (await fsp.readFile(other, 'utf-8')).replaceAll(UNTIL, '2027-01-01T00:00:00.000Z'));
  a.clock.at = new Date(Date.parse(UNTIL) + 1000);
  process.env.ESB_WORKSPACE_PATH = b;
  await sweepVoiceRecordings(a.ws);
  process.env.ESB_WORKSPACE_PATH = a.ws;
  assert.equal(await exists(path.join(a.ws, 'context-updates', updateId, 'materials', file)), false);
  assert.ok(await exists(path.join(b, 'context-updates', updateId, 'materials', file)), 'the open workspace is not touched');
});

test('a stop recorded with the workspace holds when this computer\'s settings lose it, and settings that cannot be read keep nothing usable', async (t) => {
  const { ws } = await workspace(t);
  const { id, updateId } = await digested(ws);
  await reviewed(ws, updateId, id);
  const settings = path.join(ws, '.models', 'settings.json');
  await markRevoked(ws, '2026-11-04T10:00:00.000Z');
  assert.equal((await history.detail(id)).sources.find((s) => s.kind === 'recording')!.playable, false, 'stopped with the workspace');
  const fresh = await workspace(t);
  const other = await digested(fresh.ws);
  await reviewed(fresh.ws, other.updateId, other.id);
  await fsp.writeFile(path.join(fresh.ws, '.models', 'settings.json'), '{ not json');
  assert.equal((await history.detail(other.id)).sources.find((s) => s.kind === 'recording')!.playable, false, 'unknown is not usable');
  assert.ok(settings);
});

test('room: a share of the free space and a spare that grows with the disk, not only the total limit', () => {
  const GB = 1024 ** 3;
  assert.equal(roomFor(1 * GB, { used: 0, free: 100 * GB, total: 500 * GB }), true);
  assert.equal(roomFor(1 * GB, { used: 0, free: 6 * GB, total: 64 * GB }), false, 'two copies would take a third of a small disk\'s free space');
  assert.equal(roomFor(0.5 * GB, { used: 0, free: 10.5 * GB, total: 200 * GB }), false, 'the spare is 5% of a mid-size disk (10 GB)');
  assert.equal(roomFor(0.1 * GB, { used: 0, free: 20 * GB, total: 460 * GB }), true, 'but at most 10 GB: 5% of a large disk (23 GB) would refuse a small recording with 20 GB free');
  assert.equal(roomFor(0.1 * GB, { used: 0, free: 2.1 * GB, total: 16 * GB }), false, 'at least 2 GB on a small disk');
  assert.equal(roomFor(1 * GB, { used: 19.5 * GB, free: 400 * GB, total: 1000 * GB }), false, 'the total limit');
  assert.equal(roomFor(Infinity, { used: 0, free: 400 * GB, total: 1000 * GB }), false);
});

test('no room when the folder is written: the meeting is installed with its text, and says the recording was not kept', async (t) => {
  const { ws } = await workspace(t);
  const { id, updateId, file } = await digested(ws);
  await updates.keepMaterials(updateId, true);
  // The disk filled between the digest and the review: 1.5 GB free of 64 GB, under the 2 GB spare.
  diskReader.read = async () => ({ free: 1.5 * 1024 ** 3, total: 64 * 1024 ** 3 });
  await reviewed(ws, updateId, id);
  const m = await manifest(ws, id);
  assert.deepEqual([m.audio, m.audio_removed!.map((r) => r.why)], [[], ['no_room']]);
  assert.equal(await exists(path.join(ws, 'context-updates', updateId, 'materials', file)), false, 'its copy does not stay with the kept files');
  assert.deepEqual((await history.detail(id)).voice_recordings.map((v) => v.why), ['no_room']);
});

test('the disk fills while the digest copies a recording kept for voices: the digest is made again with the transcript, and says so', async (t) => {
  const { ws } = await workspace(t);
  // The very module object the services use (patched here only for this test).
  const fs = (await import('node:module')).createRequire(path.join(process.cwd(), 'tests', 'x.js'))('fs/promises') as typeof import('fs/promises');
  const copy = fs.copyFile;
  let failed = false;
  (fs as { copyFile: typeof copy }).copyFile = (async (from: string, to: string, mode?: number) => {
    if (!failed && String(to).endsWith('-a.wav')) { failed = true; throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' }); }
    return copy(from, to, mode);
  }) as typeof copy;
  t.after(() => { (fs as { copyFile: typeof copy }).copyFile = copy; });
  const { updateId, message } = await digested(ws);
  assert.ok(failed);
  assert.match(message, /disk filled up/);
  assert.equal((await updates.get(updateId)).digest_meetings[0]!.recordings![0]!.file, null);
});

test('the review reports from the server whether the recordings are still kept, never from the date alone', async (t) => {
  const { ws, clock } = await workspace(t);
  const { updateId } = await digested(ws);
  assert.deepEqual((await updates.get(updateId)).voice_recordings.map((v) => [v.until, v.why]), [[UNTIL, null]]);
  await new TranscriptionModelService().updateSettings({ recognize_voices: false }, clock.at);
  assert.deepEqual((await updates.get(updateId)).voice_recordings.map((v) => [v.until, v.why]), [[null, 'revoked']]);
});

test('switching workspaces does not postpone the first cleanup of expired recordings', async (t) => {
  const { ws, clock } = await workspace(t);
  const { updateId, file } = await digested(ws);
  const other = await fsp.mkdtemp(path.join(os.tmpdir(), 'gtd-other-'));
  t.after(() => fsp.rm(other, { recursive: true, force: true }));
  clock.at = new Date(Date.parse(UNTIL) + 1000);
  await sweepVoiceRecordings(other);
  assert.equal(await sweepVoiceRecordings(ws, 600_000), 1);
  assert.equal(await exists(path.join(ws, 'context-updates', updateId, 'materials', file)), false);
});
