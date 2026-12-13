import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import { AddressInfo } from 'node:net';
import { createHash } from 'node:crypto';
import express from 'express';
import { ContextUpdateService } from '../src/services/contextUpdateService';
import { MeetingDigestService, type RecordingState } from '../src/services/meetingDigestService';
import { MeetingHistoryService } from '../src/services/meetingHistoryService';
import { SystemCleanupService } from '../src/services/systemCleanupService';
import { readFolder, type FolderVersion } from '../src/services/meetingFolder';
import { readHandoff } from '../src/services/speakerHandoff';
import { startCorrection } from '../src/services/meetingCorrectionService';
import { VOICE_MODEL } from '../src/services/voiceprints/service';
import { VoiceprintStore } from '../src/services/voiceprints/store';
import { moveMeetingText } from '../src/services/meetingFolder';
import { heldMeetings } from '../src/services/meetingLibrary';
import { parseMarkdown, stringifyMarkdown } from '../src/utils/markdown';

/**
 * Name each speaker once, and let remembered voices help on every path (F2): the speakers a confirmed meeting record
 * names become the names of the reviewed meeting's transcripts (fill only, once per record version), and the "sounds
 * like" suggestions still open in the queue travel with the digest: to the analysis as evidence, and to the reviewed
 * meeting's panel with Use and Not them. Fictional data only.
 */

async function workspace(t: { after: (fn: () => Promise<void> | void) => void }, keepRecordings = true): Promise<string> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'gtd-voices-across-'));
  const previous = { ws: process.env.ESB_WORKSPACE_PATH, models: process.env.ESB_MODELS_PATH, prints: process.env.ESB_VOICEPRINTS_PATH };
  process.env.ESB_WORKSPACE_PATH = dir;
  process.env.ESB_MODELS_PATH = path.join(dir, '.models');
  process.env.ESB_VOICEPRINTS_PATH = path.join(dir, '.voiceprints');
  t.after(async () => {
    for (const [key, value] of [['ESB_WORKSPACE_PATH', previous.ws], ['ESB_MODELS_PATH', previous.models], ['ESB_VOICEPRINTS_PATH', previous.prints]] as const) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    await fsp.rm(dir, { recursive: true, force: true });
  });
  for (const d of ['tasks/active', 'tasks/archive', 'context-updates', '.situation-board/routines', '.situation-board/trash', '.models', 'stakeholders/people']) {
    await fsp.mkdir(path.join(dir, d), { recursive: true });
  }
  await fsp.writeFile(path.join(dir, '.models', 'settings.json'), JSON.stringify({ keep_recordings: keepRecordings, speakers: true, recognize_voices: true }));
  for (const [id, name] of [['STK-0002', 'Kim Park'], ['STK-0003', 'Jo Lin']]) {
    await fsp.writeFile(path.join(dir, 'stakeholders', 'people', `${id}.md`), stringifyMarkdown('', { id, name, type: 'person', role: 'Fictional role', organization: 'Fictional Co' }));
  }
  await new SystemCleanupService().update({ meetings: { keep_text: true } });
  // Both people's voices are remembered (fictional embeddings), so their suggestions may name them.
  for (const [ref, name] of [['STK-0002', 'Kim Park'], ['STK-0003', 'Jo Lin']]) await remember(dir, ref, name);
  return dir;
}

async function remember(ws: string, ref: string, name: string): Promise<void> {
  const store = new VoiceprintStore();
  const embedding = Array.from({ length: 64 }, (_, i) => (i === (ref === 'STK-0002' ? 1 : 2) ? 1 : 0));
  await store.addSample(ws, {
    ref, name, model: VOICE_MODEL, consent: { version: 1, person: name, recorded_by: 'Fictional tester', at: '2026-11-01T09:00:00.000Z' },
    sample: { embedding, seconds: 12, source: { kind: 'queue', meeting: 'MQ-2026-0099', file: 'old.wav', audio_sha256: 'b'.repeat(64), transcript_sha256: 'a'.repeat(64), label: 'Speaker 1' }, at: new Date().toISOString() },
    expect: await store.snapshot(ws, ref), stillConfirmed: async () => true,
  });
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
type Hint = NonNullable<RecordingState['speaker_suggestions']>['items'];
type RecordSpeaker = { label: string; source: 'a' | 'b'; person: { name: string; ref?: string } };

/**
 * A meeting queued with two recordings (a, b) whose transcripts both have Speaker 1 and Speaker 2, digested, its record
 * confirmed with `speakers`, and its review done. `names` and `hints` are what the queue held for each recording.
 */
async function reviewed(t: { after: (fn: () => Promise<void> | void) => void }, options: {
  same?: boolean; keepRecordings?: boolean; beforeDigest?: (ws: string, id: string) => Promise<void>;
  names?: Partial<Record<'a' | 'b', { label: string; name: string; ref?: string }[]>>;
  hints?: Partial<Record<'a' | 'b', { model: string; items: Hint }>>;
  speakers?: RecordSpeaker[];
  beforeDone?: (ws: string, update: string, id: string) => Promise<void>;
} = {}) {
  const ws = await workspace(t, options.keepRecordings ?? true);
  const queue = new MeetingDigestService();
  const m = await queue.createMeeting({ title: 'Fictional design review', meeting_date: '2026-11-03' });
  const a = transcript('Fictional words.');
  const b = options.same ? a : transcript('Other fictional words.');
  await queue.addFile(m.id, 'a.wav', silentWav(1));
  await queue.addFile(m.id, 'b.wav', silentWav(2));
  await queue.addFile(m.id, 'a.transcript.md', Buffer.from(a));
  if (!options.same) await queue.addFile(m.id, 'b.transcript.md', Buffer.from(b));
  await queue.withQueue(async () => {
    const meeting = await queue.loadMeeting(m.id);
    for (const key of ['a', 'b'] as const) {
      const text = options.same || key === 'a' ? 'a.transcript.md' : 'b.transcript.md';
      const entry = meeting.files.find((f) => f.name === `${key}.wav`)!;
      const textSha = meeting.files.find((f) => f.name === text)!.sha256;
      const names = options.names?.[key] ?? [];
      const hints = options.hints?.[key];
      entry.recording = {
        status: 'done', transcript: text, transcript_sha256: textSha, seconds: 9,
        ...(names.length ? { speaker_names: { transcript_sha256: textSha, names } } : {}),
        speaker_voices: { transcript_sha256: textSha, voices: [{ label: 'Speaker 1', intervals: [[0.2, 0.9]], seconds: 0.7 }, { label: 'Speaker 2', intervals: [], seconds: 0 }] },
        ...(hints ? { speaker_suggestions: { transcript_sha256: textSha, model_sha256: hints.model, items: hints.items } } : {}),
      };
    }
    await queue.saveMeeting(meeting);
  });
  await queue.queue(m.id);
  if (options.beforeDigest) await options.beforeDigest(ws, m.id);
  const run = await queue.runNow(new Date('2026-11-03T18:00:00'));
  assert.equal(run.status, 'ok', run.message);
  const updateId = run.context_update!;
  const source = (key: 'a' | 'b') => `${m.id}-${options.same ? 'a' : key}.transcript.md`;
  const file = path.join(ws, 'context-updates', updateId, 'update.md');
  const parsed = parseMarkdown(await fsp.readFile(file, 'utf-8'));
  Object.assign(parsed.data as Record<string, unknown>, {
    status: 'in_review',
    meeting_records: [{
      id: 'M-01', title: 'Fictional design review', meeting_date: '2026-11-03', meeting: m.id, source: source('a'), attendees: [{ name: 'Kim Park' }], decisions: ['Fictional decision'],
      ...(options.speakers ? { speakers: options.speakers.map((s) => ({ label: s.label, source: source(s.source), person: s.person, reason: 'Fictional reason' })) } : {}),
    }],
  });
  await fsp.writeFile(file, stringifyMarkdown(parsed.content, parsed.data));
  const revision = (await updates.get(updateId)).meeting_records[0]!.revision;
  await updates.saveMeetingRecords(updateId, { 'M-01': { confirmation: 'confirmed', revision } });
  if (options.beforeDone) await options.beforeDone(ws, updateId, m.id);
  await updates.close(updateId);
  return { ws, id: m.id, updateId, a: sha(a), b: sha(b) };
}

const v1Of = async (ws: string, id: string): Promise<FolderVersion> => {
  const folder = await readFolder(ws, id);
  assert.equal(folder.state, 'ok');
  return (folder as { manifest: { versions: FolderVersion[] } }).manifest.versions.find((v) => v.id === 'v1')!;
};
const namesOf = (v1: FolderVersion, recording: string) => (v1.originals?.find((o) => o.source.name === recording)?.names ?? []).map((n) => `${n.label}=${n.name}${n.ref ? ` (${n.ref})` : ''}`);

/** Makes the folder look as one written before record names were taken: no originals' names, nothing taken. */
async function asOlderFolder(ws: string, id: string, keepNames = false): Promise<void> {
  const file = path.join(ws, 'meetings', id, 'meeting.json');
  const raw = JSON.parse(await fsp.readFile(file, 'utf-8'));
  delete raw.versions[0].record_fills;
  if (!keepNames) for (const o of raw.versions[0].originals ?? []) delete o.names;
  await fsp.writeFile(file, JSON.stringify(raw));
}

test('a confirmed record\'s speakers become the reviewed transcript\'s names when the folder is written, without overwriting names given in the queue', async (t) => {
  const { ws, id, updateId } = await reviewed(t, {
    names: { a: [{ label: 'Speaker 1', name: 'Kim Park', ref: 'STK-0002' }] },
    speakers: [
      { label: 'Speaker 1', source: 'a', person: { name: 'Jo Lin', ref: 'STK-0003' } },
      { label: 'Speaker 2', source: 'a', person: { name: 'Jo Lin', ref: 'STK-0003' } },
      // A name only, and someone who is not a stakeholder: not taken.
      { label: 'Speaker 1', source: 'b', person: { name: 'Visitor' } },
      { label: 'Speaker 2', source: 'b', person: { name: 'Gone Person', ref: 'STK-0099' } },
    ],
  });
  const v1 = await v1Of(ws, id);
  assert.deepEqual(namesOf(v1, 'a.wav'), ['Speaker 1=Kim Park (STK-0002)', 'Speaker 2=Jo Lin (STK-0003)'], 'the queue\'s name stays; the unnamed label is filled');
  assert.deepEqual(namesOf(v1, 'b.wav'), [], 'name-only and former stakeholders are not taken');
  const revision = (await updates.get(updateId)).meeting_records[0]!.revision;
  assert.deepEqual(v1.record_fills, [`${updateId}/M-01@${revision}`], 'the record version is taken once');
  assert.deepEqual((await history.detail(id)).originals.find((o) => o.recording === 'a.wav')!.names.map((n) => n.name), ['Kim Park', 'Jo Lin']);
});

test('a transcript two recordings share is ambiguous: the record names neither', async (t) => {
  const { ws, id, updateId } = await reviewed(t, { same: true, speakers: [{ label: 'Speaker 2', source: 'a', person: { name: 'Jo Lin', ref: 'STK-0003' } }] });
  const v1 = await v1Of(ws, id);
  assert.equal(v1.originals!.length, 2);
  assert.deepEqual([namesOf(v1, 'a.wav'), namesOf(v1, 'b.wav')], [[], []]);
  assert.equal(v1.record_fills?.length, 1, 'the record was looked at, and is not looked at again');
  // Nor later, for a folder written before.
  await asOlderFolder(ws, id);
  await updates.get(updateId);
  const again = await v1Of(ws, id);
  assert.deepEqual([namesOf(again, 'a.wav'), namesOf(again, 'b.wav'), again.record_fills?.length], [[], [], 1]);
});

test('a folder written before: the record fills only unnamed labels, once, and a name the user removes is not given back', async (t) => {
  const { ws, id, updateId, b } = await reviewed(t, {
    speakers: [
      { label: 'Speaker 2', source: 'a', person: { name: 'Jo Lin', ref: 'STK-0003' } },
      { label: 'Speaker 1', source: 'b', person: { name: 'Kim Park', ref: 'STK-0002' } },
    ],
  });
  await asOlderFolder(ws, id);
  // The user named a's Speaker 2 on the meeting page before the record's names were taken.
  await history.nameOriginalSpeakers(id, 'v1', { recording: 'a.wav', transcript_sha256: (await v1Of(ws, id)).originals![0]!.transcript_sha256 }, { 'Speaker 2': { name: 'Sam Rot' } });
  await updates.get(updateId);
  let v1 = await v1Of(ws, id);
  assert.deepEqual(namesOf(v1, 'a.wav'), ['Speaker 2=Sam Rot'], 'a name the user gave is never overwritten');
  assert.deepEqual(namesOf(v1, 'b.wav'), ['Speaker 1=Kim Park (STK-0002)'], 'an unnamed label is filled');
  assert.equal(v1.record_fills?.length, 1);

  await history.nameOriginalSpeakers(id, 'v1', { recording: 'b.wav', transcript_sha256: b }, { 'Speaker 1': null });
  await updates.get(updateId);
  await updates.get(updateId);
  v1 = await v1Of(ws, id);
  assert.deepEqual(namesOf(v1, 'b.wav'), [], 'removed, and a retry does not fill it again');
});

test('a correction\'s speakers are taken only once it is finished', async (t) => {
  const { ws, id, updateId, a } = await reviewed(t);
  assert.deepEqual(namesOf(await v1Of(ws, id), 'a.wav'), []);
  const correction = await startCorrection(id);
  const env = correction.correction!;
  const base = (await updates.get(updateId)).meeting_records[0]!;
  const file = path.join(ws, 'context-updates', correction.id, 'update.md');
  const parsed = parseMarkdown(await fsp.readFile(file, 'utf-8'));
  Object.assign(parsed.data as Record<string, unknown>, {
    status: 'in_review', analyzed_at: new Date().toISOString(),
    meeting_records: [{
      id: base.id, title: base.title, meeting_date: base.meeting_date, meeting: env.meeting, source: base.source, amends: env.base,
      attendees: base.attendees, decisions: base.decisions, open_questions: [], action_items: [],
      speakers: [{ label: 'Speaker 2', source: `${id}-a.transcript.md`, person: { name: 'Jo Lin', ref: 'STK-0003' }, reason: 'Named in the call.' }],
      corrections: [{ field: 'speakers', before: 'Speaker 2', after: 'Jo Lin', reason: 'Jo Lin answers to her name.', sure: true }],
    }],
  });
  await fsp.writeFile(file, stringifyMarkdown(parsed.content, parsed.data));
  await updates.saveMeetingRecords(correction.id, { 'M-01': { confirmation: 'confirmed', revision: (await updates.get(correction.id)).meeting_records[0]!.revision } });
  // Confirmed but not finished: still reversible, so nothing is taken.
  await updates.get(updateId);
  await updates.get(correction.id);
  assert.deepEqual(namesOf(await v1Of(ws, id), 'a.wav'), []);

  assert.equal((await updates.approve(correction.id)).status, 'done');
  const v1 = await v1Of(ws, id);
  assert.deepEqual(namesOf(v1, 'a.wav'), ['Speaker 2=Jo Lin (STK-0003)'], 'the finished correction names the speaker');
  assert.equal(v1.originals!.find((o) => o.source.name === 'a.wav')!.transcript_sha256, a, 'on the transcript its evidence names');
  const revision = (await updates.get(correction.id)).meeting_records[0]!.revision;
  assert.ok(v1.record_fills!.includes(`${correction.id}/M-01@${revision}`));
});

async function voiceRoutes(t: { after: (fn: () => void) => void }) {
  const { default: router } = await import('../src/routes/voiceprints');
  const { errorHandler } = await import('../src/middleware/errorHandler');
  const app = express();
  app.use(express.json());
  app.use('/api/voiceprints', router);
  app.use(errorHandler);
  const listener = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => listener.once('listening', resolve));
  t.after(() => listener.close());
  const base = `http://127.0.0.1:${(listener.address() as AddressInfo).port}/api/voiceprints`;
  return (url: string, body: unknown) => fetch(`${base}${url}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
}

test('open suggestions travel with the digest: evidence in meetings.md, and Use or Not them on the reviewed meeting', async (t) => {
  let handed: Awaited<ReturnType<typeof readHandoff>> = null;
  let listed = '';
  const { ws, id, a, b } = await reviewed(t, {
    names: { a: [{ label: 'Speaker 1', name: 'Kim Park', ref: 'STK-0002' }] },
    hints: {
      // Speaker 1 is named already: its suggestion is not open, so it stays behind.
      a: { model: VOICE_MODEL.sha256, items: [{ label: 'Speaker 1', ref: 'STK-0002', score: 0.9 }, { label: 'Speaker 2', ref: 'STK-0003', score: 0.91 }] },
      b: { model: VOICE_MODEL.sha256, items: [{ label: 'Speaker 1', ref: 'STK-0002', score: 0.74 }] },
    },
    beforeDone: async (w, u) => {
      handed = await readHandoff(w, u);
      listed = await fsp.readFile(path.join(w, 'context-updates', u, 'materials', 'meetings.md'), 'utf-8');
    },
  });
  // Handed over with the speaker model, only the open ones.
  const recordings = handed!.meetings[0]!.recordings;
  assert.deepEqual(recordings.map((r) => [r.source.name, r.suggestions?.model_sha256, r.suggestions?.items.map((i) => i.label)]), [
    ['a.wav', VOICE_MODEL.sha256, ['Speaker 2']], ['b.wav', VOICE_MODEL.sha256, ['Speaker 1']],
  ]);
  // The analysis sees them as hints, with the person's name and how strong the match is.
  assert.match(listed, new RegExp(`voice_suggestions: \\["${id}-a\\.transcript\\.md: Speaker 2 sounds like Jo Lin \\(STK-0003\\), strong match", `));
  assert.match(listed, new RegExp(`"${id}-b\\.transcript\\.md: Speaker 1 sounds like Kim Park \\(STK-0002\\), likely match"`));
  assert.match(listed, /never a name the user confirmed/);
  assert.doesNotMatch(listed, /a\.transcript\.md: Speaker 1 sounds like/, 'a named speaker\'s suggestion is not listed');

  // The reviewed meeting's panel shows them, bound to the model.
  const detail = await history.detail(id);
  assert.deepEqual(detail.originals.map((o) => [o.recording, o.suggestions.map((i) => `${i.label}>${i.ref}`), o.model_sha256]), [
    ['a.wav', ['Speaker 2>STK-0003'], VOICE_MODEL.sha256], ['b.wav', ['Speaker 1>STK-0002'], VOICE_MODEL.sha256],
  ]);

  const post = await voiceRoutes(t);
  const source = (recording: string, transcript_sha256: string) => ({ kind: 'folder', meeting: id, version: 'v1', recording, transcript_sha256 });
  // A stale speaker model or a stale transcript is refused, and changes nothing.
  assert.equal((await post('/suggestions/use', { source: source('a.wav', a), label: 'Speaker 2', ref: 'STK-0003', model_sha256: 'c'.repeat(64) })).status, 409);
  assert.equal((await post('/suggestions/use', { source: source('a.wav', b), label: 'Speaker 2', ref: 'STK-0003', model_sha256: VOICE_MODEL.sha256 })).status, 409);
  assert.equal((await post('/suggestions/use', { source: source('a.wav', a), label: 'Speaker 2', ref: 'STK-0002', model_sha256: VOICE_MODEL.sha256 })).status, 409, 'another person than suggested');
  assert.deepEqual(namesOf(await v1Of(ws, id), 'a.wav'), ['Speaker 1=Kim Park (STK-0002)']);
  // Use names the speaker on that recording only.
  assert.equal((await post('/suggestions/use', { source: source('a.wav', a), label: 'Speaker 2', ref: 'STK-0003', model_sha256: VOICE_MODEL.sha256 })).status, 204);
  assert.deepEqual(namesOf(await v1Of(ws, id), 'a.wav'), ['Speaker 1=Kim Park (STK-0002)', 'Speaker 2=Jo Lin (STK-0003)']);
  assert.deepEqual(namesOf(await v1Of(ws, id), 'b.wav'), []);
  // Not them hides only the suggestion the page showed: another person, another model or a stale transcript is refused.
  const dismiss = (body: Record<string, unknown>) => post('/suggestions/dismiss', { source: source('b.wav', b), label: 'Speaker 1', ref: 'STK-0002', model_sha256: VOICE_MODEL.sha256, ...body });
  assert.equal((await dismiss({ ref: 'STK-0003' })).status, 409);
  assert.equal((await dismiss({ model_sha256: 'c'.repeat(64) })).status, 409);
  assert.equal((await dismiss({ ref: undefined })).status, 409, 'a page that did not say which suggestion');
  assert.equal((await dismiss({ source: source('b.wav', a) })).status, 409);
  assert.equal((await history.detail(id)).originals[1]!.suggestions.length, 1, 'refused clicks change nothing');
  assert.equal((await dismiss({})).status, 204);
  assert.equal((await dismiss({})).status, 409, 'already gone');
  const after = await history.detail(id);
  assert.deepEqual(after.originals.map((o) => o.suggestions.length), [0, 0]);
  assert.deepEqual(namesOf(await v1Of(ws, id), 'b.wav'), [], 'Not them names no one');
});

test('Not them from a stale page: a label named meanwhile in another window keeps its hidden suggestion', async (t) => {
  const { ws, id, a } = await reviewed(t, { hints: { a: { model: VOICE_MODEL.sha256, items: [{ label: 'Speaker 2', ref: 'STK-0003', score: 0.91 }] } } });
  const post = await voiceRoutes(t);
  // Another window names Speaker 2 someone else; this one still shows the suggestion and clicks Not them.
  await history.nameOriginalSpeakers(id, 'v1', { recording: 'a.wav', transcript_sha256: a }, { 'Speaker 2': { name: 'Sam Rot' } });
  const source = { kind: 'folder', meeting: id, version: 'v1', recording: 'a.wav', transcript_sha256: a };
  assert.equal((await post('/suggestions/dismiss', { source, label: 'Speaker 2', ref: 'STK-0003', model_sha256: VOICE_MODEL.sha256 })).status, 409);
  // The name is taken back: the suggestion is there again, as it was never dismissed.
  await history.nameOriginalSpeakers(id, 'v1', { recording: 'a.wav', transcript_sha256: a }, { 'Speaker 2': null });
  assert.deepEqual((await history.detail(id)).originals[0]!.suggestions.map((i) => i.ref), ['STK-0003']);
  assert.ok((await v1Of(ws, id)).originals![0]!.suggestions);
});

test('a suggestion made with another speaker model is not handed on, and one stored with it is not shown', async (t) => {
  let listed = '';
  const { ws, id, a } = await reviewed(t, {
    hints: { a: { model: 'c'.repeat(64), items: [{ label: 'Speaker 2', ref: 'STK-0003', score: 0.95 }] }, b: { model: VOICE_MODEL.sha256, items: [{ label: 'Speaker 2', ref: 'STK-0003', score: 0.95 }] } },
    beforeDone: async (w, u) => { listed = await fsp.readFile(path.join(w, 'context-updates', u, 'materials', 'meetings.md'), 'utf-8'); },
  });
  assert.doesNotMatch(listed, /a\.transcript\.md: Speaker 2 sounds like/);
  assert.match(listed, /b\.transcript\.md: Speaker 2 sounds like Jo Lin/);
  // A folder whose suggestions were made with a model no longer in use: hidden, and Use is refused.
  const file = path.join(ws, 'meetings', id, 'meeting.json');
  const raw = JSON.parse(await fsp.readFile(file, 'utf-8'));
  raw.versions[0].originals[0].suggestions = { model_sha256: 'c'.repeat(64), items: [{ label: 'Speaker 2', ref: 'STK-0003', score: 0.95 }] };
  await fsp.writeFile(file, JSON.stringify(raw));
  assert.deepEqual((await history.detail(id)).originals.map((o) => o.suggestions.length), [0, 1]);
  await assert.rejects(history.nameOriginalSpeakers(id, 'v1', { recording: 'a.wav', transcript_sha256: a }, { 'Speaker 2': { name: 'Jo Lin', ref: 'STK-0003' } }, { label: 'Speaker 2', ref: 'STK-0003', model_sha256: VOICE_MODEL.sha256 }), /no longer there/);
});

test('a suggestion for a voice forgotten, a deleted stakeholder, or with recognition off goes nowhere', async (t) => {
  let listed = '';
  let handed: Awaited<ReturnType<typeof readHandoff>> = null;
  const { ws, id, a, b } = await reviewed(t, {
    hints: {
      a: { model: VOICE_MODEL.sha256, items: [{ label: 'Speaker 1', ref: 'STK-0002', score: 0.91 }, { label: 'Speaker 2', ref: 'STK-0003', score: 0.91 }] },
      b: { model: VOICE_MODEL.sha256, items: [{ label: 'Speaker 2', ref: 'STK-0003', score: 0.91 }] },
    },
    // Before the digest: Kim's voice is forgotten.
    beforeDigest: async (w) => { await new VoiceprintStore().forget(w, 'STK-0002'); },
    beforeDone: async (w, u) => {
      handed = await readHandoff(w, u);
      listed = await fsp.readFile(path.join(w, 'context-updates', u, 'materials', 'meetings.md'), 'utf-8');
    },
  });
  assert.doesNotMatch(listed, /STK-0002|Kim Park\b.*match/, 'a forgotten voice is not handed to the analysis');
  assert.match(listed, /Speaker 2 sounds like Jo Lin/);
  assert.deepEqual(handed!.meetings[0]!.recordings[0]!.suggestions!.items.map((i) => i.ref), ['STK-0003']);

  // After the digest: the stakeholder is deleted; the panel no longer shows the suggestion, and Use is refused.
  await fsp.rm(path.join(ws, 'stakeholders', 'people', 'STK-0003.md'));
  assert.deepEqual((await history.detail(id)).originals.map((o) => o.suggestions.length), [0, 0]);
  const post = await voiceRoutes(t);
  const use = () => post('/suggestions/use', { source: { kind: 'folder', meeting: id, version: 'v1', recording: 'b.wav', transcript_sha256: b }, label: 'Speaker 2', ref: 'STK-0003', model_sha256: VOICE_MODEL.sha256 });
  assert.equal((await use()).status, 409);
  // Back as a stakeholder, but Recognize known voices turned off: still nothing shown, nothing used.
  await fsp.writeFile(path.join(ws, 'stakeholders', 'people', 'STK-0003.md'), stringifyMarkdown('', { id: 'STK-0003', name: 'Jo Lin', type: 'person', role: 'Fictional role', organization: 'Fictional Co' }));
  assert.deepEqual((await history.detail(id)).originals.map((o) => o.suggestions.length), [1, 1]);
  await fsp.writeFile(path.join(ws, '.models', 'settings.json'), JSON.stringify({ keep_recordings: true, speakers: true, recognize_voices: false }));
  assert.deepEqual((await history.detail(id)).originals.map((o) => o.suggestions.length), [0, 0]);
  assert.equal((await use()).status, 409);
  assert.deepEqual(namesOf(await v1Of(ws, id), 'b.wav'), []);
  void a;
});

test('with recognition off when the digest is made, no suggestion goes to the analysis', async (t) => {
  let listed = '';
  await reviewed(t, {
    hints: { a: { model: VOICE_MODEL.sha256, items: [{ label: 'Speaker 2', ref: 'STK-0003', score: 0.91 }] } },
    beforeDigest: async (w) => { await fsp.writeFile(path.join(w, '.models', 'settings.json'), JSON.stringify({ keep_recordings: true, speakers: true, recognize_voices: false })); },
    beforeDone: async (w, u) => { listed = await fsp.readFile(path.join(w, 'context-updates', u, 'materials', 'meetings.md'), 'utf-8'); },
  });
  assert.doesNotMatch(listed, /^ {2}voice_suggestions:/m);
});

test('recordings sharing one transcript: their conflicting suggestions stay on their own panels, never in meetings.md', async (t) => {
  let listed = '';
  const { id } = await reviewed(t, {
    same: true,
    hints: {
      a: { model: VOICE_MODEL.sha256, items: [{ label: 'Speaker 1', ref: 'STK-0002', score: 0.91 }] },
      b: { model: VOICE_MODEL.sha256, items: [{ label: 'Speaker 1', ref: 'STK-0003', score: 0.91 }] },
    },
    beforeDone: async (w, u) => { listed = await fsp.readFile(path.join(w, 'context-updates', u, 'materials', 'meetings.md'), 'utf-8'); },
  });
  assert.doesNotMatch(listed, /^ {2}voice_suggestions:/m);
  assert.deepEqual((await history.detail(id)).originals.map((o) => [o.recording, o.suggestions.map((i) => i.ref)]), [['a.wav', ['STK-0002']], ['b.wav', ['STK-0003']]]);
});

test('a transcript that cannot be read now takes nothing yet: once it is back, the record fills it, keeping edits made meanwhile', async (t) => {
  const { ws, id, updateId, a } = await reviewed(t, {
    speakers: [
      { label: 'Speaker 2', source: 'a', person: { name: 'Jo Lin', ref: 'STK-0003' } },
      { label: 'Speaker 1', source: 'b', person: { name: 'Kim Park', ref: 'STK-0002' } },
    ],
  });
  await asOlderFolder(ws, id);
  const moved = path.join(ws, 'meetings', id, 'v1', `${id}-b.transcript.md`);
  const aside = path.join(ws, 'aside.md');
  await fsp.rename(moved, aside);
  await updates.get(updateId);
  let v1 = await v1Of(ws, id);
  assert.deepEqual([namesOf(v1, 'a.wav'), namesOf(v1, 'b.wav'), v1.record_fills ?? []], [[], [], []], 'nothing taken while b cannot be read');
  // Meanwhile the user names a's Speaker 1 by hand.
  await history.nameOriginalSpeakers(id, 'v1', { recording: 'a.wav', transcript_sha256: a }, { 'Speaker 1': { name: 'Sam Rot' } });
  await fsp.rename(aside, moved);
  await updates.get(updateId);
  v1 = await v1Of(ws, id);
  assert.deepEqual(namesOf(v1, 'a.wav'), ['Speaker 1=Sam Rot', 'Speaker 2=Jo Lin (STK-0003)']);
  assert.deepEqual(namesOf(v1, 'b.wav'), ['Speaker 1=Kim Park (STK-0002)']);
  assert.equal(v1.record_fills?.length, 1);
});

test('a finished correction that cannot be read now: the original is not taken in its place', async (t) => {
  const { ws, id, updateId } = await reviewed(t, { speakers: [{ label: 'Speaker 2', source: 'a', person: { name: 'Kim Park', ref: 'STK-0002' } }] });
  const correction = await startCorrection(id);
  const env = correction.correction!;
  const base = (await updates.get(updateId)).meeting_records[0]!;
  const file = path.join(ws, 'context-updates', correction.id, 'update.md');
  const parsed = parseMarkdown(await fsp.readFile(file, 'utf-8'));
  Object.assign(parsed.data as Record<string, unknown>, {
    status: 'in_review', analyzed_at: new Date().toISOString(),
    meeting_records: [{
      id: base.id, title: base.title, meeting_date: base.meeting_date, meeting: env.meeting, source: base.source, amends: env.base,
      attendees: base.attendees, decisions: base.decisions, open_questions: [], action_items: [],
      speakers: [{ label: 'Speaker 2', source: `${id}-a.transcript.md`, person: { name: 'Jo Lin', ref: 'STK-0003' }, reason: 'Named in the call.' }],
      corrections: [{ field: 'speakers', before: 'Kim Park', after: 'Jo Lin', reason: 'Jo Lin answers to her name.', sure: true }],
    }],
  });
  await fsp.writeFile(file, stringifyMarkdown(parsed.content, parsed.data));
  await updates.saveMeetingRecords(correction.id, { 'M-01': { confirmation: 'confirmed', revision: (await updates.get(correction.id)).meeting_records[0]!.revision } });
  assert.equal((await updates.approve(correction.id)).status, 'done');
  // As a folder written before; the finished correction's update.md cannot be read for a moment.
  await asOlderFolder(ws, id);
  const saved = await fsp.readFile(file, 'utf-8');
  await fsp.writeFile(file, '---\n: [unreadable\n---\n');
  await updates.get(updateId);
  assert.deepEqual(namesOf(await v1Of(ws, id), 'a.wav'), [], 'not Kim Park from the superseded original');
  await fsp.writeFile(file, saved);
  await updates.get(correction.id);
  assert.deepEqual(namesOf(await v1Of(ws, id), 'a.wav'), ['Speaker 2=Jo Lin (STK-0003)']);
});

test('the folder is written with the record\'s names itself, before any later cleanup could add them', async (t) => {
  const { ws, id, updateId } = await reviewed(t, {
    speakers: [{ label: 'Speaker 2', source: 'a', person: { name: 'Jo Lin', ref: 'STK-0003' } }],
    beforeDone: async (_w, u) => { await updates.keepMaterials(u, true); },
  });
  // Written again from the kept files, by the install step alone (no cleanup runs after it here).
  await fsp.rm(path.join(ws, 'meetings', id), { recursive: true });
  const update = (await updates.list()).find((u) => u.id === updateId)!;
  const m = heldMeetings(update).find((x) => x.id === id)!;
  const revision = update.meeting_records[0]!.revision;
  const evidence = (parseMarkdown(await fsp.readFile(path.join(ws, 'context-updates', updateId, 'update.md'), 'utf-8')).data['meeting_records'] as { speakers_evidence: Record<string, string> }[])[0]!.speakers_evidence;
  await moveMeetingText(ws, update, [m], new Set(m.files), new Date(), {
    keepMaterials: true,
    confirmed: async () => ({ key: `${updateId}/M-01@${revision}`, speakers: [{ label: 'Speaker 2', source: `${id}-a.transcript.md`, name: 'Jo Lin', ref: 'STK-0003' }], evidence }),
  });
  const v1 = await v1Of(ws, id);
  assert.deepEqual(namesOf(v1, 'a.wav'), ['Speaker 2=Jo Lin (STK-0003)']);
  assert.deepEqual(v1.record_fills, [`${updateId}/M-01@${revision}`]);
});

test('an automatic-path digest without kept audio: a suggestion alone is handed over, a dismissed one is not', async (t) => {
  let handed: Awaited<ReturnType<typeof readHandoff>> = null;
  const { id } = await reviewed(t, {
    keepRecordings: false,
    hints: { a: { model: VOICE_MODEL.sha256, items: [{ label: 'Speaker 1', ref: 'STK-0002', score: 0.91 }, { label: 'Speaker 2', ref: 'STK-0003', score: 0.91 }] } },
    beforeDigest: async (_w, meeting) => {
      const { MeetingTranscriptionService } = await import('../src/services/meetingTranscription');
      const q = await new MeetingDigestService().loadMeeting(meeting);
      await new MeetingTranscriptionService().dismissSuggestion(meeting, 'a.wav', q.files.find((f) => f.name === 'a.wav')!.recording!.transcript_sha256, 'Speaker 1');
    },
    beforeDone: async (w, u) => { handed = await readHandoff(w, u); },
  });
  const a = handed!.meetings[0]!.recordings.find((r) => r.source.name === 'a.wav')!;
  assert.equal(a.audio, null, 'the audio left with the queue');
  assert.deepEqual(a.suggestions!.items.map((i) => i.label), ['Speaker 2']);
  assert.deepEqual((await history.detail(id)).originals.find((o) => o.recording === 'a.wav')!.suggestions.map((i) => i.label), ['Speaker 2']);
});
