import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import { createHash } from 'node:crypto';
import { ContextUpdateService } from '../src/services/contextUpdateService';
import { MeetingDigestService } from '../src/services/meetingDigestService';
import { MeetingHistoryService } from '../src/services/meetingHistoryService';
import { SystemCleanupService } from '../src/services/systemCleanupService';
import { readFolder, type FolderVersion } from '../src/services/meetingFolder';
import { readHandoff } from '../src/services/speakerHandoff';
import { setAnalysisRunning } from '../src/services/runState';
import { parseVoiceSource, VoiceprintService } from '../src/services/voiceprints/service';
import { VoiceprintStore } from '../src/services/voiceprints/store';
import { normalize } from '../src/services/transcription/voices';
import { parseMarkdown, stringifyMarkdown } from '../src/utils/markdown';
import type { TranscriptionEngine } from '../src/services/transcription/engine';
import type { TranscriptionModelService } from '../src/services/transcriptionModels';
import type { StakeholderService } from '../src/services/stakeholderService';

/**
 * Naming speakers and remembering voices while a meeting's context update waits for its review (reviewSpeakers.ts):
 * names go to the update's private speakers file under its lock and reach the meeting folder's v1 when the review is
 * done; a voice is remembered only from the recording the update still holds, with its recorded hash. Fictional data.
 */

type T = { after: (fn: () => Promise<void> | void) => void };

async function workspace(t: T, keepRecordings: boolean): Promise<string> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'gtd-review-speakers-'));
  const previous = { ws: process.env.ESB_WORKSPACE_PATH, models: process.env.ESB_MODELS_PATH };
  process.env.ESB_WORKSPACE_PATH = dir;
  process.env.ESB_MODELS_PATH = path.join(dir, '.models');
  t.after(async () => {
    if (previous.ws === undefined) delete process.env.ESB_WORKSPACE_PATH; else process.env.ESB_WORKSPACE_PATH = previous.ws;
    if (previous.models === undefined) delete process.env.ESB_MODELS_PATH; else process.env.ESB_MODELS_PATH = previous.models;
    await fsp.rm(dir, { recursive: true, force: true });
  });
  for (const d of ['tasks/active', 'tasks/archive', 'context-updates', '.situation-board/routines', '.situation-board/trash', '.models', 'stakeholders/people']) {
    await fsp.mkdir(path.join(dir, d), { recursive: true });
  }
  await fsp.writeFile(path.join(dir, '.models', 'settings.json'), JSON.stringify({ keep_recordings: keepRecordings }));
  await new SystemCleanupService().update({ meetings: { keep_text: true } });
  return dir;
}

function silentWav(seconds: number): Buffer {
  const data = Buffer.alloc(16000 * 2 * seconds);
  const head = Buffer.alloc(44);
  head.write('RIFF', 0, 'ascii'); head.writeUInt32LE(36 + data.length, 4); head.write('WAVE', 8, 'ascii');
  head.write('fmt ', 12, 'ascii'); head.writeUInt32LE(16, 16); head.writeUInt16LE(1, 20); head.writeUInt16LE(1, 22);
  head.writeUInt32LE(16000, 24); head.writeUInt32LE(32000, 28); head.writeUInt16LE(2, 32); head.writeUInt16LE(16, 34);
  head.write('data', 36, 'ascii'); head.writeUInt32LE(data.length, 40);
  return Buffer.concat([head, data]);
}

const sha = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');
const transcript = (words: string) => `[00:00:00 → 00:00:05] Speaker 1\n  ${words}\n\n[00:00:05 → 00:00:09] Speaker 2\n  More fictional words.\n`;
const updates = new ContextUpdateService();
const history = new MeetingHistoryService();
const status = (code: number, pattern?: RegExp) => (err: Error & { statusCode?: number }) => err.statusCode === code && (!pattern || pattern.test(err.message));

/** A meeting with two recordings, named in the queue (a: Speaker 1 = Kim Park), digested, and analyzed: in review. */
async function inReview(t: T, options: { keep?: boolean } = {}) {
  const ws = await workspace(t, options.keep ?? true);
  const queue = new MeetingDigestService();
  const m = await queue.createMeeting({ title: 'Fictional design review', meeting_date: '2026-11-03' });
  const a = transcript('Fictional words.');
  const b = transcript('Other fictional words.');
  await queue.addFile(m.id, 'a.wav', silentWav(1));
  await queue.addFile(m.id, 'b.wav', silentWav(2));
  await queue.addFile(m.id, 'a.transcript.md', Buffer.from(a));
  await queue.addFile(m.id, 'b.transcript.md', Buffer.from(b));
  await queue.withQueue(async () => {
    const meeting = await queue.loadMeeting(m.id);
    for (const [audio, text, names] of [['a.wav', 'a.transcript.md', [{ label: 'Speaker 1', name: 'Kim Park', ref: 'STK-0002' }]], ['b.wav', 'b.transcript.md', []]] as const) {
      const entry = meeting.files.find((f) => f.name === audio)!;
      const textSha = meeting.files.find((f) => f.name === text)!.sha256;
      entry.recording = {
        status: 'done', transcript: text, transcript_sha256: textSha, seconds: 9,
        ...(names.length ? { speaker_names: { transcript_sha256: textSha, names: [...names] } } : {}),
        // Only a's speakers have stretches: b was transcribed without telling speakers apart.
        ...(audio === 'a.wav' ? { speaker_voices: { transcript_sha256: textSha, voices: [{ label: 'Speaker 1', intervals: [[0.2, 0.9]], seconds: 0.7 }, { label: 'Speaker 2', intervals: [], seconds: 0 }] } } : {}),
      };
    }
    await queue.saveMeeting(meeting);
  });
  await queue.queue(m.id);
  const run = await queue.runNow(new Date('2026-11-03T18:00:00'));
  assert.equal(run.status, 'ok', run.message);
  const updateId = run.context_update!;
  const file = path.join(ws, 'context-updates', updateId, 'update.md');
  const parsed = parseMarkdown(await fsp.readFile(file, 'utf-8'));
  Object.assign(parsed.data as Record<string, unknown>, {
    status: 'in_review',
    meeting_records: [{ id: 'M-01', title: 'Fictional design review', meeting_date: '2026-11-03', meeting: m.id, source: `${m.id}-a.transcript.md`, attendees: [{ name: 'Kim Park' }], decisions: ['Fictional decision'] }],
  });
  await fsp.writeFile(file, stringifyMarkdown(parsed.content, parsed.data));
  const materials = path.join(ws, 'context-updates', updateId, 'materials');
  const setStatus = async (value: string) => {
    const p = parseMarkdown(await fsp.readFile(file, 'utf-8'));
    (p.data as Record<string, unknown>)['status'] = value;
    await fsp.writeFile(file, stringifyMarkdown(p.content, p.data));
  };
  const finish = async () => {
    const revision = (await updates.get(updateId)).meeting_records[0]!.revision;
    await updates.saveMeetingRecords(updateId, { 'M-01': { confirmation: 'confirmed', revision } });
    await updates.close(updateId);
  };
  const name = (recording: string, transcript_sha256: string, names: Record<string, unknown>, update: string = updateId) =>
    history.nameReviewSpeakers(m.id, { update, recording, transcript_sha256 }, names);
  return { ws, id: m.id, updateId, a: sha(a), b: sha(b), materials, setStatus, finish, name };
}

const v1Of = async (ws: string, id: string): Promise<FolderVersion> => {
  const folder = await readFolder(ws, id);
  assert.equal(folder.state, 'ok');
  return (folder as { manifest: { versions: FolderVersion[] } }).manifest.versions.find((v) => v.id === 'v1')!;
};

test('names given while the update waits for review reach the meeting folder when it is done, a taken-back name included', async (t) => {
  const { ws, id, updateId, a, b, finish, name } = await inReview(t);
  // The page offers both recordings for naming, from the update's materials.
  const before = await history.detail(id);
  assert.deepEqual(before.originals.map((o) => [o.recording, o.file, o.audio_kept, o.timings, o.review?.update]), [
    ['a.wav', `${id}-a.wav`, true, true, updateId], ['b.wav', `${id}-b.wav`, true, false, updateId],
  ]);
  assert.deepEqual(before.originals[0]!.names, [{ label: 'Speaker 1', name: 'Kim Park', ref: 'STK-0002' }], 'the names given in the queue');
  const record = JSON.stringify((await updates.get(updateId)).meeting_records);

  await name('a.wav', a, { 'Speaker 1': null, 'Speaker 2': { name: 'Jo Lin', ref: 'STK-0003' } });
  await name('b.wav', b, { 'Speaker 2': { name: 'Guest' } });
  assert.deepEqual((await history.detail(id)).originals.map((o) => o.names.map((n) => `${n.label}=${n.name}`)), [['Speaker 2=Jo Lin'], ['Speaker 2=Guest']]);
  assert.equal(JSON.stringify((await updates.get(updateId)).meeting_records), record, 'the meeting record is reviewed apart: untouched');
  assert.doesNotMatch(await fsp.readFile(path.join(ws, 'context-updates', updateId, 'update.md'), 'utf-8'), /Jo Lin/, 'nothing an agent reads changes');
  // The stretches handed over by the digest stay with the renamed recording.
  assert.deepEqual((await readHandoff(ws, updateId))!.meetings[0]!.recordings.find((r) => r.source.name === 'a.wav')!.voices[0]!.intervals, [[0.2, 0.9]]);

  await finish();
  const v1 = await v1Of(ws, id);
  assert.deepEqual(v1.originals!.map((o) => [o.source.name, (o.names ?? []).map((n) => `${n.label}=${n.name}`)]), [['a.wav', ['Speaker 2=Jo Lin']], ['b.wav', ['Speaker 2=Guest']]],
    'the review\'s names, and Kim Park taken back does not come back from the queue');
  assert.deepEqual(v1.originals![0]!.voices[0]!.intervals, [[0.2, 0.9]]);
  // Done: this is no longer a review source; the meeting names on its own folder.
  await assert.rejects(name('a.wav', a, { 'Speaker 1': null }), status(409, /review is done/));
  const detail = await history.detail(id);
  assert.ok(detail.originals.every((o) => !o.review), 'the page names on the folder now');
});

test('stale clicks are refused: another transcript, a transcript changed on disk, another update, a label it does not have', async (t) => {
  const { id, a, b, materials, name } = await inReview(t);
  await assert.rejects(name('a.wav', b, { 'Speaker 1': null }), status(409, /changed meanwhile/), 'the transcript the page showed');
  await assert.rejects(name('a.wav', a, { 'Speaker 7': { name: 'Kim Park' } }), status(400, /no Speaker 7/));
  await assert.rejects(name('a.wav', a, { 'Speaker 1': { name: '' } }), status(400, /Invalid name/));
  await assert.rejects(name('../update.md', a, {}), status(400, /Invalid recording/));
  await assert.rejects(name('c.wav', a, {}), status(404));
  await assert.rejects(name('a.wav', a, {}, 'CU-2026-0999'), status(409, /another update/));
  await fsp.appendFile(path.join(materials, `${id}-a.transcript.md`), 'edited');
  await assert.rejects(name('a.wav', a, { 'Speaker 1': null }), status(409, /changed meanwhile/), 'bytes on disk, not only the recorded hash');
  assert.deepEqual((await history.detail(id)).originals.map((o) => o.recording), ['b.wav'], 'a changed transcript is not offered');
});

test('naming works while an analysis runs (agents never write the speakers file), not while the digest still moves meetings in', async (t) => {
  const { ws, id, updateId, a, setStatus, name } = await inReview(t);
  await setStatus('analyzing');
  setAnalysisRunning(ws, updateId, true);
  t.after(() => setAnalysisRunning(ws, updateId, false));
  await name('a.wav', a, { 'Speaker 2': { name: 'Jo Lin', ref: 'STK-0003' } });
  assert.deepEqual((await history.detail(id)).originals[0]!.names.map((n) => n.label), ['Speaker 1', 'Speaker 2']);
  for (const s of ['ready', 'approved', 'applying']) {
    await setStatus(s);
    await name('a.wav', a, { 'Speaker 2': { name: 'Jo Lin', ref: 'STK-0003' } });
  }
  // The digest writes the same file while its meetings leave the queue: no naming meanwhile.
  await fsp.writeFile(path.join(ws, '.situation-board', 'routines', 'meeting-digest-batch.json'), JSON.stringify({ update_id: updateId }));
  await assert.rejects(name('a.wav', a, { 'Speaker 1': null }), status(409, /still moving its meetings/));
});

// ---- remembering a voice during review --------------------------------------------------------------------------

const DIM = 128;
const voice = (n: number) => { const v = new Array<number>(DIM).fill(0); v[n] = 1; return normalize(v)!; };

function voices(ws: string, root: string, enabled = true) {
  const calls: { wav: string; intervals: unknown[] }[] = [];
  const models = {
    readSettings: async () => ({ model: 'whisper-large-v3-turbo', language: 'auto', speakers: true, recognize_voices: enabled }),
    installedPath: async () => '/fictional/models',
  } as unknown as TranscriptionModelService;
  const engine = { embed: async (wav: string, intervals: unknown[]) => { calls.push({ wav, intervals }); return intervals.map(() => voice(1)); } } as unknown as TranscriptionEngine;
  const stakeholders = { listStakeholders: async () => [{ id: 'STK-0002', name: 'Kim Park' }, { id: 'STK-0003', name: 'Jo Lin' }] } as unknown as StakeholderService;
  const store = new VoiceprintStore(() => root);
  return { service: new VoiceprintService(store, engine, models, new MeetingDigestService(), stakeholders, () => ws), store, calls };
}

test('Remember voice during review: from the recording the update holds, with consent, refused when stale or done', async (t) => {
  const { ws, id, updateId, a, materials, finish, name } = await inReview(t);
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'gtd-review-voices-'));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const { service, store, calls } = voices(ws, root);
  const src = { kind: 'review', update: updateId, meeting: id, recording: 'a.wav', transcript_sha256: a };
  assert.deepEqual(parseVoiceSource(src), src);
  assert.throws(() => parseVoiceSource({ ...src, update: '../CU-2026-0001' }), /Invalid update/);
  assert.throws(() => parseVoiceSource({ ...src, recording: '.hidden' }), /Invalid recording/);

  // Consent first, for the person named; recognition must be on.
  await assert.rejects(service.remember({ source: src, label: 'Speaker 1' }), /consent/);
  await assert.rejects(service.remember({ source: src, label: 'Speaker 1', consent: true, consent_ref: 'STK-0003' }), /name changed/);
  await assert.rejects(voices(ws, root, false).service.remember({ source: src, label: 'Speaker 1', consent: true, consent_ref: 'STK-0002' }), /Turn on/);
  await assert.rejects(service.remember({ source: { ...src, transcript_sha256: 'f'.repeat(64) }, label: 'Speaker 1', consent: true, consent_ref: 'STK-0002' }), /changed meanwhile/);
  assert.equal(calls.length, 0, 'nothing was read before every check passed');

  const view = await service.remember({ source: src, label: 'Speaker 1', consent: true, consent_ref: 'STK-0002' });
  assert.equal(view.ref, 'STK-0002');
  assert.ok(calls[0]!.wav.endsWith(`${id}-a.wav`), 'read from the update\'s copy of the recording');
  assert.deepEqual(calls[0]!.intervals, [{ start: 0.2, end: 0.9 }]);
  const sample = (await store.read(ws, 'STK-0002'))!.samples[0]!.source;
  // Stored as the recording as queued: the same speech as a queue sample and as the reviewed original's alias.
  assert.deepEqual({ ...sample }, { kind: 'queue', meeting: id, file: 'a.wav', audio_sha256: sha(silentWav(1)), transcript_sha256: a, label: 'Speaker 1' });

  // A name taken back during review takes back the sample it gave.
  await name('a.wav', a, { 'Speaker 1': null });
  await service.afterNaming(src as never, ['Speaker 1'], []);
  assert.equal(await store.read(ws, 'STK-0002'), null);

  // The recording changed in materials/: nothing is read or saved.
  await name('a.wav', a, { 'Speaker 1': { name: 'Kim Park', ref: 'STK-0002' } });
  await fsp.appendFile(path.join(materials, `${id}-a.wav`), Buffer.alloc(2));
  await assert.rejects(service.remember({ source: src, label: 'Speaker 1', consent: true, consent_ref: 'STK-0002' }), /recording changed/);
  assert.equal(await store.read(ws, 'STK-0002'), null);

  // Done: no longer a source; the meeting's own folder is.
  await fsp.writeFile(path.join(materials, `${id}-a.wav`), silentWav(1));
  await finish();
  await assert.rejects(service.remember({ source: src, label: 'Speaker 1', consent: true, consent_ref: 'STK-0002' }), /review is done/);
});

test('without the recording in the update (Keep recordings off), speakers are named but no voice is remembered', async (t) => {
  const { ws, id, updateId, a, name } = await inReview(t, { keep: false });
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'gtd-review-voices-'));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const { service, calls } = voices(ws, root);
  const view = (await history.detail(id)).originals;
  assert.deepEqual(view.map((o) => [o.file, o.audio_kept, o.timings]), [[`${id}-a.transcript.md`, false, false], [`${id}-b.transcript.md`, false, false]]);
  await name('a.wav', a, { 'Speaker 2': { name: 'Jo Lin', ref: 'STK-0003' } });
  await assert.rejects(service.remember({ source: { kind: 'review', update: updateId, meeting: id, recording: 'a.wav', transcript_sha256: a }, label: 'Speaker 1', consent: true, consent_ref: 'STK-0002' }), /not kept in its update/);
  assert.equal(calls.length, 0);
});

// ---- the edges a review source must hold to (review of the first version) ----------------------------------------

test('taking back the only name during review installs no name, never the queue\'s', async (t) => {
  const { ws, id, a, finish, name } = await inReview(t);
  await name('a.wav', a, { 'Speaker 1': null });
  await finish();
  assert.equal((await v1Of(ws, id)).originals!.find((o) => o.source.name === 'a.wav')!.names, undefined, 'Kim Park does not come back');
});

test('the naming body must say which update the page showed', async (t) => {
  const { id, a } = await inReview(t);
  await assert.rejects(history.nameReviewSpeakers(id, { recording: 'a.wav', transcript_sha256: a }, { 'Speaker 1': null }), status(400, /Invalid update/));
});

test('a damaged speakers file is never written over, and the page shows the names as read only', async (t) => {
  const { ws, id, updateId, a, name } = await inReview(t);
  const file = path.join(ws, 'context-updates', updateId, '.meeting-speakers.json');
  await fsp.writeFile(file, '{bad');
  await assert.rejects(name('a.wav', a, { 'Speaker 1': null }), status(409, /cannot be read/));
  assert.equal(await fsp.readFile(file, 'utf-8'), '{bad', 'unchanged');
  assert.deepEqual((await history.detail(id)).originals.map((o) => [o.editable, o.blocked]), [[false, 'damaged'], [false, 'damaged']]);
});

test('while the digest still moves meetings in, the page shows the names as read only', async (t) => {
  const { ws, id, updateId } = await inReview(t);
  assert.deepEqual((await history.detail(id)).originals.map((o) => [o.editable, o.blocked]), [[true, null], [true, null]]);
  await fsp.writeFile(path.join(ws, '.situation-board', 'routines', 'meeting-digest-batch.json'), JSON.stringify({ update_id: updateId }));
  assert.deepEqual((await history.detail(id)).originals.map((o) => [o.editable, o.blocked]), [[false, 'digest'], [false, 'digest']]);
});

test('a deleted meeting is not named during review', async (t) => {
  const { ws, id, updateId, a, name } = await inReview(t);
  const file = path.join(ws, 'context-updates', updateId, 'update.md');
  const p = parseMarkdown(await fsp.readFile(file, 'utf-8'));
  (p.data as Record<string, unknown>)['deleted_meetings'] = [{ meeting: id, at: '2026-11-04T09:00:00.000Z', files: [], trash: null, by: 'user' }];
  await fsp.writeFile(file, stringifyMarkdown(p.content, p.data));
  await assert.rejects(name('a.wav', a, { 'Speaker 1': null }), status(410, /deleted/));
});

test('without Meetings keeping text or recordings, the page says the names will not reach a folder', async (t) => {
  const { id } = await inReview(t, { keep: false });
  assert.deepEqual((await history.detail(id)).originals.map((o) => o.folder_expected), [true, true], 'meeting text kept (the workspace default here)');
  await new SystemCleanupService().update({ meetings: { keep_text: false } });
  assert.deepEqual((await history.detail(id)).originals.map((o) => o.folder_expected), [false, false]);
});

test('naming and taking samples back wait for the update\'s lock (approval and cleanup hold it)', async (t) => {
  const { ws, id, updateId, a } = await inReview(t);
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'gtd-review-voices-'));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const { service } = voices(ws, root);
  let open!: () => void;
  const gate = new Promise<void>((r) => { open = r; });
  const held = updates.withLock(updateId, () => gate);
  const done: string[] = [];
  const naming = history.nameReviewSpeakers(id, { update: updateId, recording: 'a.wav', transcript_sha256: a }, { 'Speaker 2': { name: 'Guest' } }).then(() => done.push('naming'));
  const cleanup = service.afterNaming({ kind: 'review', update: updateId, meeting: id, recording: 'a.wav', transcript_sha256: a }, ['Speaker 2'], []).then(() => done.push('cleanup'));
  await new Promise((r) => setTimeout(r, 150));
  assert.deepEqual(done, [], 'neither ran while the lock was held');
  open();
  await Promise.all([held, naming, cleanup]);
  assert.deepEqual(done.sort(), ['cleanup', 'naming']);
});

test('stretches that end after the recording are not used: the voice cannot be remembered', async (t) => {
  const { ws, id, updateId, a } = await inReview(t);
  const file = path.join(ws, 'context-updates', updateId, '.meeting-speakers.json');
  const raw = JSON.parse(await fsp.readFile(file, 'utf-8'));
  raw.meetings[0].recordings.find((r: { source: { name: string } }) => r.source.name === 'a.wav').voices[0].intervals = [[0.2, 5]];
  await fsp.writeFile(file, JSON.stringify(raw));
  const a0 = (await history.detail(id)).originals[0]!;
  assert.deepEqual([a0.timings, a0.labels[0]!.can_remember], [false, false], 'a 1-second recording has no speech at 5 s');
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'gtd-review-voices-'));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const { service, calls } = voices(ws, root);
  await assert.rejects(service.remember({ source: { kind: 'review', update: updateId, meeting: id, recording: 'a.wav', transcript_sha256: a }, label: 'Speaker 1', consent: true, consent_ref: 'STK-0002' }), /too little speech/);
  assert.equal(calls.length, 0);
});

test('Remember saves nothing when the name changes, or the review is done, while the voice is read', async (t) => {
  const { ws, id, updateId, a, finish, name } = await inReview(t);
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'gtd-review-voices-'));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const src = { kind: 'review', update: updateId, meeting: id, recording: 'a.wav', transcript_sha256: a };
  let during: () => Promise<unknown> = async () => {};
  const { service, store } = voices(ws, root);
  // The engine is the moment between reading the source and saving: the naming lands then.
  (service as unknown as { engine: { embed: (w: string, i: unknown[]) => Promise<unknown> } }).engine.embed = async (_w, intervals) => { await during(); return intervals.map(() => voice(1)); };
  during = () => name('a.wav', a, { 'Speaker 1': { name: 'Jo Lin', ref: 'STK-0003' } });
  await assert.rejects(service.remember({ source: src, label: 'Speaker 1', consent: true, consent_ref: 'STK-0002' }), /name changed/);
  assert.equal(await store.read(ws, 'STK-0002'), null);
  await name('a.wav', a, { 'Speaker 1': { name: 'Kim Park', ref: 'STK-0002' } });
  during = finish;
  await assert.rejects(service.remember({ source: src, label: 'Speaker 1', consent: true, consent_ref: 'STK-0002' }), /review is done/, 'says so, not "the name changed"');
  assert.equal(await store.read(ws, 'STK-0002'), null);
});

test('taking a name back during review drops only that recording\'s sample, never another recording\'s with the same label', async (t) => {
  const { ws, id, updateId, a, b, name } = await inReview(t);
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'gtd-review-voices-'));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const { service, store } = voices(ws, root);
  const other = { kind: 'queue' as const, meeting: id, file: 'b.wav', audio_sha256: sha(silentWav(2)), transcript_sha256: b, label: 'Speaker 1' };
  const consent = { version: 1, person: 'Kim Park', recorded_by: 'Fictional (x)', at: '2026-11-04T09:00:00.000Z' };
  await store.addSample(ws, { ref: 'STK-0002', name: 'Kim Park', model: { id: 'fictional', sha256: 'c'.repeat(64) }, consent, expect: await store.snapshot(ws, 'STK-0002'), stillConfirmed: async () => true,
    sample: { embedding: voice(1), seconds: 5, source: other, at: '2026-11-04T09:00:00.000Z' } });
  await name('a.wav', a, { 'Speaker 1': null });
  await service.afterNaming({ kind: 'review', update: updateId, meeting: id, recording: 'a.wav', transcript_sha256: a }, ['Speaker 1'], []);
  assert.deepEqual((await store.read(ws, 'STK-0002'))!.samples.map((s) => s.source.file), ['b.wav']);
});

test('"Sounds like" use and dismiss refuse a review source', async (t) => {
  const { id, updateId, a } = await inReview(t);
  const express = (await import('express')).default;
  const { default: router } = await import('../src/routes/voiceprints');
  const { errorHandler } = await import('../src/middleware/errorHandler');
  const app = express();
  app.use(express.json());
  app.use('/api/voiceprints', router);
  app.use(errorHandler);
  const listener = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => listener.once('listening', resolve));
  t.after(() => listener.close());
  const base = `http://127.0.0.1:${(listener.address() as import('node:net').AddressInfo).port}/api/voiceprints/suggestions`;
  const source = { kind: 'review', update: updateId, meeting: id, recording: 'a.wav', transcript_sha256: a };
  for (const action of ['use', 'dismiss']) {
    const res = await fetch(`${base}/${action}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ source, label: 'Speaker 1', ref: 'STK-0002', model_sha256: 'a'.repeat(64) }) });
    assert.equal(res.status, 409, action);
  }
});

test('audio whose recorded hash is not the recording\'s is not held: naming only', async (t) => {
  const { ws, id, updateId, a } = await inReview(t);
  const file = path.join(ws, 'context-updates', updateId, 'update.md');
  const p = parseMarkdown(await fsp.readFile(file, 'utf-8'));
  const digest = (p.data as { digest_meetings: { files: { file: string; sha256: string }[] }[] }).digest_meetings[0]!;
  digest.files = digest.files.map((f) => (f.file === `${id}-a.wav` ? { ...f, sha256: 'e'.repeat(64) } : f));
  await fsp.writeFile(file, stringifyMarkdown(p.content, p.data));
  assert.equal((await history.detail(id)).originals[0]!.audio_kept, false);
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'gtd-review-voices-'));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const { service, calls } = voices(ws, root);
  await assert.rejects(service.remember({ source: { kind: 'review', update: updateId, meeting: id, recording: 'a.wav', transcript_sha256: a }, label: 'Speaker 1', consent: true, consent_ref: 'STK-0002' }), /not kept in its update/);
  assert.equal(calls.length, 0);
});

test('the update says which of its meetings have recordings, and once done which got a folder of their own', async (t) => {
  const { id, updateId, finish } = await inReview(t);
  assert.deepEqual((await updates.get(updateId)).held_meetings.map((m) => [m.id, m.recorded, m.has_folder]), [[id, true, undefined]]);
  await finish();
  assert.deepEqual((await updates.get(updateId)).held_meetings.map((m) => [m.id, m.recorded, m.has_folder]), [[id, true, true]]);
});
