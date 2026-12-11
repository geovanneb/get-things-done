import { mock, test } from 'node:test';
import assert from 'node:assert/strict';
import * as fsp from 'node:fs/promises';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { createHash } from 'node:crypto';
import { ContextUpdateService } from '../src/services/contextUpdateService';
import { MeetingDigestService } from '../src/services/meetingDigestService';
import { MeetingHistoryService } from '../src/services/meetingHistoryService';
import { SystemCleanupService } from '../src/services/systemCleanupService';
import { readFolder, type FolderVersion } from '../src/services/meetingFolder';
import { nameOriginalSpeakers, nameVersionSpeakers } from '../src/services/meetingVersions';
import { parseHandoff, readHandoff, writeHandoff } from '../src/services/speakerHandoff';
import { parseMarkdown, stringifyMarkdown } from '../src/utils/markdown';

/**
 * Names on a reviewed meeting's original transcripts (#517): the queue's speaker names and clean stretches survive the
 * digest and its review, into the meeting folder's v1 as one entry per recording, and can be changed there without
 * touching the confirmed record, its hash, the transcript bytes or anything shared. Fictional data only.
 */

async function workspace(t: { after: (fn: () => Promise<void> | void) => void }, keepRecordings: boolean): Promise<string> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'gtd-original-speakers-'));
  const previous = { ws: process.env.ESB_WORKSPACE_PATH, models: process.env.ESB_MODELS_PATH };
  process.env.ESB_WORKSPACE_PATH = dir;
  process.env.ESB_MODELS_PATH = path.join(dir, '.models');
  t.after(async () => {
    if (previous.ws === undefined) delete process.env.ESB_WORKSPACE_PATH; else process.env.ESB_WORKSPACE_PATH = previous.ws;
    if (previous.models === undefined) delete process.env.ESB_MODELS_PATH; else process.env.ESB_MODELS_PATH = previous.models;
    await fsp.rm(dir, { recursive: true, force: true });
  });
  for (const d of ['tasks/active', 'tasks/archive', 'context-updates', '.situation-board/routines', '.situation-board/trash', '.models']) {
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

/**
 * A meeting queued with two recordings whose transcripts both have Speaker 1 and Speaker 2, named in the queue,
 * digested, its record confirmed, and its review done. `same`: both transcripts have the very same text.
 */
async function reviewed(t: { after: (fn: () => Promise<void> | void) => void }, options: {
  keep?: boolean; same?: boolean; beforeDigest?: (ws: string, id: string) => Promise<void>; beforeDone?: (ws: string, update: string, id: string) => Promise<void>;
} = {}) {
  const ws = await workspace(t, options.keep ?? true);
  const queue = new MeetingDigestService();
  const m = await queue.createMeeting({ title: 'Fictional design review', meeting_date: '2026-11-03' });
  const a = transcript('Fictional words.');
  const b = options.same ? a : transcript('Other fictional words.');
  await queue.addFile(m.id, 'a.wav', silentWav(1));
  await queue.addFile(m.id, 'b.wav', silentWav(2));
  await queue.addFile(m.id, 'a.transcript.md', Buffer.from(a));
  // The queue refuses a second file with the same bytes: equal transcripts are two recordings sharing one file.
  if (!options.same) await queue.addFile(m.id, 'b.transcript.md', Buffer.from(b));
  await queue.withQueue(async () => {
    const meeting = await queue.loadMeeting(m.id);
    for (const [audio, text, names] of [['a.wav', 'a.transcript.md', [{ label: 'Speaker 1', name: 'Kim Park', ref: 'STK-0002' }]], ['b.wav', options.same ? 'a.transcript.md' : 'b.transcript.md', [{ label: 'Speaker 1', name: 'Jo Lin', ref: 'STK-0003' }, { label: 'Speaker 2', name: 'Guest' }]]] as const) {
      const entry = meeting.files.find((f) => f.name === audio)!;
      const textSha = meeting.files.find((f) => f.name === text)!.sha256;
      entry.recording = {
        status: 'done', transcript: text, transcript_sha256: textSha, seconds: 9,
        speaker_names: { transcript_sha256: textSha, names: [...names] },
        speaker_voices: { transcript_sha256: textSha, voices: [{ label: 'Speaker 1', intervals: [[0.2, 0.9]], seconds: 0.7 }, { label: 'Speaker 2', intervals: [], seconds: 0 }] },
      };
    }
    await queue.saveMeeting(meeting);
  });
  await queue.queue(m.id);
  if (options.beforeDigest) await options.beforeDigest(ws, m.id);
  const run = await queue.runNow(new Date('2026-11-03T18:00:00'));
  assert.equal(run.status, 'ok', run.message);
  const updateId = run.context_update!;
  // An analysis leaves a record of the meeting, which the review confirms.
  const file = path.join(ws, 'context-updates', updateId, 'update.md');
  const parsed = parseMarkdown(await fsp.readFile(file, 'utf-8'));
  Object.assign(parsed.data as Record<string, unknown>, {
    status: 'in_review',
    meeting_records: [{ id: 'M-01', title: 'Fictional design review', meeting_date: '2026-11-03', meeting: m.id, source: `${m.id}-a.transcript.md`, attendees: [{ name: 'Kim Park' }], decisions: ['Fictional decision'] }],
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

/** What naming must never change: the record (revision, confirmation hash), every v1 file's bytes. */
async function untouched(ws: string, id: string, updateId: string) {
  const update = await updates.get(updateId);
  const raw = parseMarkdown(await fsp.readFile(path.join(ws, 'context-updates', updateId, 'update.md'), 'utf-8')).data as { meeting_records: { confirmed_hash?: string }[] };
  const v1 = await v1Of(ws, id);
  const bytes = await Promise.all(v1.files.map(async (f) => [f.name, sha(await fsp.readFile(path.join(ws, 'meetings', id, 'v1', f.name)))]));
  return JSON.stringify({ revision: update.meeting_records[0]!.revision, confirmation: update.meeting_records[0]!.confirmation, hash: raw.meeting_records[0]!.confirmed_hash, files: v1.files, bytes });
}

test('a digest hands its recordings\' speakers to the meeting folder privately, and v1 keeps one entry per recording', async (t) => {
  let handed: unknown = null;
  let inUpdate = '';
  let materials: string[] = [];
  const { ws, id, updateId, a, b } = await reviewed(t, {
    beforeDone: async (w, u) => {
      handed = await readHandoff(w, u);
      inUpdate = await fsp.readFile(path.join(w, 'context-updates', u, 'update.md'), 'utf-8');
      materials = await fsp.readdir(path.join(w, 'context-updates', u, 'materials'));
    },
  });
  // The handoff: names and stretch times only, keyed by the recording and its files, outside update.md and materials/.
  const h = handed as { meetings: { meeting: string; recordings: { source: { name: string }; audio: { name: string } | null; voices: unknown[] }[] }[] };
  assert.equal(h.meetings[0]!.meeting, id);
  assert.deepEqual(h.meetings[0]!.recordings.map((r) => [r.source.name, r.audio?.name]), [['a.wav', `${id}-a.wav`], ['b.wav', `${id}-b.wav`]]);
  assert.doesNotMatch(JSON.stringify(handed), /embedding|consent|score/);
  // 0.9 as a number of its own: update.md's timestamps (10.920Z) contain the same digits.
  assert.doesNotMatch(inUpdate, /intervals|(?<![\d.])0\.9(?!\d)/, 'no stretch reaches update.md');
  assert.ok(!materials.some((n) => n.includes('speakers')), 'nor materials/');
  assert.equal(await readHandoff(ws, updateId), null, 'retired once the folder is written');
  assert.equal(await fsp.lstat(path.join(ws, 'context-updates', updateId, '.meeting-speakers.json')).then(() => true, () => false), false);

  const v1 = await v1Of(ws, id);
  assert.deepEqual(v1.originals!.map((o) => [o.source.name, o.from?.name, o.transcript, o.transcript_sha256]), [
    ['a.wav', `${id}-a.wav`, `${id}-a.transcript.md`, a],
    ['b.wav', `${id}-b.wav`, `${id}-b.transcript.md`, b],
  ]);
  assert.deepEqual(v1.originals![0]!.voices, [{ label: 'Speaker 1', intervals: [[0.2, 0.9]], seconds: 0.7 }, { label: 'Speaker 2', intervals: [], seconds: 0 }]);
  assert.deepEqual(v1.originals![1]!.names, [{ label: 'Speaker 1', name: 'Jo Lin', ref: 'STK-0003' }, { label: 'Speaker 2', name: 'Guest' }]);

  // The page: each original with its labels, names, and whether a voice can be remembered from it.
  const detail = await history.detail(id);
  assert.deepEqual(detail.originals.map((o) => [o.recording, o.file, o.shown, o.audio_kept, o.timings]), [['a.wav', `${id}-a.wav`, true, true, true], ['b.wav', `${id}-b.wav`, true, true, true]]);
  assert.deepEqual(detail.originals[0]!.labels, [{ label: 'Speaker 1', seconds: 0.7, can_remember: true }, { label: 'Speaker 2', seconds: 0, can_remember: false }]);
  assert.deepEqual(detail.originals[0]!.names, [{ label: 'Speaker 1', name: 'Kim Park', ref: 'STK-0002' }]);
});

test('naming one recording\'s Speaker 1 never touches the other\'s, the record, its hash or the transcript bytes', async (t) => {
  const { ws, id, updateId, a, b } = await reviewed(t);
  const before = await untouched(ws, id, updateId);
  const searchBefore = JSON.stringify(await history.search('fictional words'));
  const name = (recording: string, transcript_sha256: string, names: Record<string, unknown>) =>
    history.nameOriginalSpeakers(id, 'v1', { recording, transcript_sha256 }, names);

  await name('a.wav', a, { 'Speaker 1': { name: 'Sam Rot' } });
  await name('b.wav', b, { 'Speaker 1': null });
  // Reopened from disk.
  const v1 = await v1Of(ws, id);
  assert.deepEqual(v1.originals!.find((o) => o.source.name === 'a.wav')!.names, [{ label: 'Speaker 1', name: 'Sam Rot' }]);
  assert.deepEqual(v1.originals!.find((o) => o.source.name === 'b.wav')!.names, [{ label: 'Speaker 2', name: 'Guest' }], 'only the label asked for');
  assert.deepEqual((await history.detail(id)).originals.map((o) => o.names.map((n) => `${n.label}=${n.name}`)), [['Speaker 1=Sam Rot'], ['Speaker 2=Guest']]);
  assert.equal(await untouched(ws, id, updateId), before, 'record, confirmation hash and transcript bytes are as they were');
  assert.equal(JSON.stringify(await history.search('fictional words')), searchBefore, 'search reads what it read before');

  const status = (code: number, pattern?: RegExp) => (err: Error & { statusCode?: number }) => err.statusCode === code && (!pattern || pattern.test(err.message));
  await assert.rejects(name('a.wav', b, { 'Speaker 1': null }), status(409, /changed meanwhile/), 'the transcript the page showed');
  await assert.rejects(name('a.wav', a, { 'Speaker 7': { name: 'Kim Park' } }), status(400, /no Speaker 7/));
  await assert.rejects(name('a.wav', a, { 'Speaker 1': { name: '' } }), status(400, /Invalid name/));
  await assert.rejects(name('../meeting.json', a, {}), status(400, /Invalid recording/));
  await assert.rejects(name('c.wav', a, {}), status(404));
  await assert.rejects(history.nameOriginalSpeakers(id, 'v9', { recording: 'a.wav', transcript_sha256: a }, {}), status(404));
  await assert.rejects(name('a.wav', a, Object.fromEntries(Array.from({ length: 201 }, (_, i) => [`Speaker ${i + 1}`, null]))), status(400, /At most/));
  // Without a recording, the reviewed version is not named as a Transcribe again version (as before).
  await assert.rejects(nameVersionSpeakers(ws, id, { version: 'v1', transcript_sha256: a }, {}), /not told apart/);
  // A transcript changed on disk is never named as if it were the reviewed text.
  await fsp.appendFile(path.join(ws, 'meetings', id, 'v1', `${id}-a.transcript.md`), 'tampered');
  await assert.rejects(name('a.wav', a, { 'Speaker 1': null }), status(409, /changed since it was kept/));
});

test('two recordings with the very same transcript are still told apart by recording', async (t) => {
  const { ws, id, a, b } = await reviewed(t, { same: true });
  assert.equal(a, b);
  const v1 = await v1Of(ws, id);
  assert.equal(v1.originals!.length, 2);
  assert.equal(v1.originals![0]!.transcript, v1.originals![1]!.transcript, 'one transcript file, saved once');
  assert.deepEqual(v1.originals!.map((o) => [o.source.name, o.names?.find((n) => n.label === 'Speaker 1')?.name]), [['a.wav', 'Kim Park'], ['b.wav', 'Jo Lin']]);
  await history.nameOriginalSpeakers(id, 'v1', { recording: 'a.wav', transcript_sha256: a }, { 'Speaker 1': null });
  assert.deepEqual((await v1Of(ws, id)).originals!.map((o) => [o.source.name, o.names?.find((n) => n.label === 'Speaker 1')?.name ?? null]), [['a.wav', null], ['b.wav', 'Jo Lin']]);
  // Each original belongs to its own kept recording on the page, never to the other.
  assert.deepEqual((await history.detail(id)).originals.map((o) => o.file), [`${id}-a.wav`, `${id}-b.wav`]);
});

test('a digest interrupted after publishing hands the speakers over when it is finished, before the queue is released', async (t) => {
  let backup = '';
  let recovered: unknown = null;
  const { ws, id } = await reviewed(t, {
    beforeDigest: async (w, m) => {
      backup = path.join(w, '.queue-backup');
      await fsp.cp(path.join(w, 'context-updates', 'meeting-queue', m), backup, { recursive: true });
    },
    beforeDone: async (w, u, m) => {
      // As if the dashboard stopped right after update.md was written, with the handoff file lost: the queue still holds
      // the meeting, and the batch file holds the speakers it pinned when it chose the meeting.
      const handoff = path.join(w, 'context-updates', u, '.meeting-speakers.json');
      const pinned = (await readHandoff(w, u))!.meetings;
      await fsp.rm(handoff);
      const queueDir = path.join(w, 'context-updates', 'meeting-queue', m);
      await fsp.cp(backup, queueDir, { recursive: true });
      // Names edited in the queue manifest after publication, with the same recordings and transcripts: never imported.
      const manifest = path.join(queueDir, 'meeting.md');
      await fsp.writeFile(manifest, (await fsp.readFile(manifest, 'utf-8')).replaceAll('Kim Park', 'Edited Later'));
      const entry = (await updates.get(u)).digest_meetings[0]!;
      const batchFile = path.join(w, '.situation-board', 'routines', 'meeting-digest-batch.json');
      await fsp.writeFile(batchFile, JSON.stringify({
        meetings: [m], expected: [{ id: m, files: entry.files.map((f) => ({ file: f.file, sha256: f.sha256 })), recordings: entry.recordings }],
        update_id: u, published: true, started_at: '2026-11-03T18:00:00Z', speakers: pinned,
      }));
      // A handoff that cannot be read now is an error, never absence: the meeting stays in the queue.
      await fsp.mkdir(handoff);
      const failed = await new MeetingDigestService().runNow(new Date('2026-11-03T18:04:00'));
      assert.equal(failed.status, 'error', failed.message);
      assert.equal(await fsp.lstat(queueDir).then(() => true, () => false), true, 'not released without its speakers');
      await fsp.rmdir(handoff);
      // The queue cannot be read either: the pinned copy is all that is needed.
      await fsp.writeFile(path.join(queueDir, 'meeting.md'), 'not a manifest');
      const finished = await new MeetingDigestService().runNow(new Date('2026-11-03T18:05:00'));
      assert.match(finished.message, /Finished digest/);
      recovered = await readHandoff(w, u);
      await fsp.rm(queueDir, { recursive: true, force: true });
    },
  });
  const r = (recovered as { meetings: { recordings: { voices: unknown[]; names: { name: string }[] }[] }[] }).meetings[0]!.recordings;
  assert.deepEqual(r.map((x) => x.voices.length), [2, 2]);
  assert.equal(r[0]!.names[0]!.name, 'Kim Park', 'the names pinned when the meeting was chosen, not a later edit');
  assert.deepEqual((await v1Of(ws, id)).originals!.map((o) => o.voices[0]?.intervals), [[[0.2, 0.9]], [[0.2, 0.9]]]);
});

test('a recording not kept keeps its names but no stretches; a handoff that does not match its files gives none', async (t) => {
  const discarded = await reviewed(t, { keep: false });
  const v1 = await v1Of(discarded.ws, discarded.id);
  assert.deepEqual(v1.originals!.map((o) => [o.source.name, o.from, o.voices.length, o.names?.length]), [['a.wav', null, 0, 1], ['b.wav', null, 0, 2]]);
  const view = (await history.detail(discarded.id)).originals;
  assert.deepEqual(view.map((o) => [o.file, o.audio_kept, o.timings]), [[`${discarded.id}-a.transcript.md`, false, false], [`${discarded.id}-b.transcript.md`, false, false]]);
});

test('a handoff naming other files than the digest\'s is not used for stretches, and one for another update is refused', async (t) => {
  const { ws, id } = await reviewed(t, {
    beforeDone: async (w, u) => {
      const file = path.join(w, 'context-updates', u, '.meeting-speakers.json');
      const raw = JSON.parse(await fsp.readFile(file, 'utf-8'));
      raw.meetings[0].recordings[0].transcript.sha256 = 'f'.repeat(64);
      await fsp.writeFile(file, JSON.stringify(raw));
      assert.equal(parseHandoff({ ...raw, update_id: 'CU-2026-0999' }, u), null);
    },
  });
  const v1 = await v1Of(ws, id);
  assert.deepEqual(v1.originals!.map((o) => [o.source.name, o.voices.length, o.names?.[0]?.name]), [['a.wav', 0, 'Kim Park'], ['b.wav', 2, 'Jo Lin']], 'names still come from the digest\'s own record');
});

test('meetings reviewed before originals were kept: names start from the update, once, and a cleared name stays cleared', async (t) => {
  const { ws, id, updateId, a } = await reviewed(t);
  // As a folder written before this change: v1 lists files only.
  const manifestFile = path.join(ws, 'meetings', id, 'meeting.json');
  const raw = JSON.parse(await fsp.readFile(manifestFile, 'utf-8'));
  delete raw.versions[0].originals;
  await fsp.writeFile(manifestFile, JSON.stringify(raw));
  const before = await untouched(ws, id, updateId);

  const seeded = (await history.detail(id)).originals;
  assert.deepEqual(seeded.map((o) => [o.recording, o.timings, o.names.map((n) => n.name)]), [['a.wav', false, ['Kim Park']], ['b.wav', false, ['Jo Lin', 'Guest']]], 'from the names the update saved');
  assert.ok(seeded.every((o) => o.labels.every((l) => !l.can_remember)), 'no stretches: no voice to remember here');

  await history.nameOriginalSpeakers(id, 'v1', { recording: 'a.wav', transcript_sha256: a }, { 'Speaker 1': null });
  const after = (await history.detail(id)).originals;
  assert.deepEqual(after.map((o) => [o.recording, o.names.map((n) => n.name)]), [['a.wav', []], ['b.wav', ['Jo Lin', 'Guest']]], 'cleared, and still cleared on reload');
  const stored = await v1Of(ws, id);
  assert.deepEqual(stored.originals!.map((o) => o.source.name), ['a.wav'], 'only the recording that was named is stored');
  assert.equal(await untouched(ws, id, updateId), before);
});

test('the handoff is written once, a finished folder is never written again, and damaged originals are left out', async (t) => {
  const { ws, id, updateId, a } = await reviewed(t);
  // A retry with the same pinned copy writes nothing; a copy that differs from the pinned one is replaced by it.
  const other = 'CU-2026-0998';
  await fsp.mkdir(path.join(ws, 'context-updates', other), { recursive: true });
  const first = [{ meeting: id, recordings: [{ source: { name: 'a.wav', sha256: a }, audio: null, transcript: { name: 'a.md', sha256: a }, names: [{ label: 'Speaker 1', name: 'Kim Park' }], voices: [] }] }];
  await writeHandoff(ws, other, first);
  const file = path.join(ws, 'context-updates', other, '.meeting-speakers.json');
  const written = await fsp.stat(file);
  await writeHandoff(ws, other, first);
  assert.equal((await fsp.stat(file)).mtimeMs, written.mtimeMs, 'nothing written again');
  await writeHandoff(ws, other, [{ ...first[0]!, recordings: [{ ...first[0]!.recordings[0]!, names: [{ label: 'Speaker 1', name: 'Jo Lin' }] }] }]);
  assert.equal((await readHandoff(ws, other))!.meetings[0]!.recordings[0]!.names[0]!.name, 'Jo Lin');
  await writeHandoff(ws, other, first);
  await writeHandoff(ws, 'CU-2026-0997', [{ meeting: id, recordings: [{ ...first[0]!.recordings[0]!, names: [] }] }]);
  assert.equal(await readHandoff(ws, 'CU-2026-0997'), null, 'nothing to hand over: nothing written');
  // A partial handoff (one meeting of two) is completed from the pinned copy, keeping what was handed over.
  const second = { meeting: 'MQ-2026-0099', recordings: [{ ...first[0]!.recordings[0]!, names: [{ label: 'Speaker 1', name: 'Jo Lin' }] }] };
  await writeHandoff(ws, other, [first[0]!, second]);
  assert.deepEqual((await readHandoff(ws, other))!.meetings.map((m) => [m.meeting, m.recordings[0]!.names[0]!.name]), [[id, 'Kim Park'], ['MQ-2026-0099', 'Jo Lin']]);
  // An entry that kept its names but lost its stretches (or any other field) is not the pinned one: it is replaced.
  const timed = { meeting: 'MQ-2026-0098', recordings: [{ ...first[0]!.recordings[0]!, audio: { name: 'a.wav', sha256: a }, voices: [{ label: 'Speaker 1', intervals: [[0.2, 0.9]] as [number, number][], seconds: 0.7 }], seconds: 9 }] };
  await writeHandoff(ws, other, [{ ...timed, recordings: [{ ...timed.recordings[0]!, voices: [{ ...timed.recordings[0]!.voices[0]!, intervals: [] }] }] }]);
  await writeHandoff(ws, other, [timed]);
  assert.deepEqual((await readHandoff(ws, other))!.meetings.find((m) => m.meeting === 'MQ-2026-0098')!.recordings[0]!.voices[0]!.intervals, [[0.2, 0.9]]);
  // A handoff that cannot be read is an error, never taken for absence.
  await fsp.mkdir(path.join(ws, 'context-updates', 'CU-2026-0997', '.meeting-speakers.json'), { recursive: true });
  await assert.rejects(writeHandoff(ws, 'CU-2026-0997', first), /not a file/);

  // A name changed on the reviewed meeting survives every later cleanup of its update.
  await history.nameOriginalSpeakers(id, 'v1', { recording: 'a.wav', transcript_sha256: a }, { 'Speaker 2': { name: 'Guest' } });
  await updates.get(updateId);
  await updates.get(updateId);
  assert.deepEqual((await v1Of(ws, id)).originals![0]!.names!.map((n) => n.name), ['Kim Park', 'Guest']);

  // An entry for a transcript v1 does not list with that hash is left out, never the meeting.
  const manifestFile = path.join(ws, 'meetings', id, 'meeting.json');
  const raw = JSON.parse(await fsp.readFile(manifestFile, 'utf-8'));
  raw.versions[0].originals[1].transcript_sha256 = 'f'.repeat(64);
  raw.versions[0].originals.push({ ...raw.versions[0].originals[0] });
  await fsp.writeFile(manifestFile, JSON.stringify(raw));
  const v1 = await v1Of(ws, id);
  assert.deepEqual(v1.originals!.map((o) => o.source.name), ['a.wav'], 'a damaged entry and a second entry for one recording are dropped');
  // Audio no longer listed: the names stay, the stretches go.
  raw.audio = [];
  await fsp.writeFile(manifestFile, JSON.stringify(raw));
  assert.deepEqual((await v1Of(ws, id)).originals![0]!.voices, []);
  await assert.rejects(nameOriginalSpeakers(ws, id, { version: 'v1', recording: 'a.wav', transcript_sha256: 'f'.repeat(64) }, {}, () => null), /changed meanwhile/);
});

test('a folder that cannot be written yet keeps the handoff; once the obstruction is gone, v1 gets its stretches', async (t) => {
  let obstruction = '';
  const { ws, id, updateId } = await reviewed(t, {
    beforeDone: async (w, _u, m) => {
      await fsp.mkdir(path.join(w, 'meetings'), { recursive: true });
      obstruction = path.join(w, 'meetings', m);
      await fsp.writeFile(obstruction, 'not a folder');
    },
  });
  assert.ok(await readHandoff(ws, updateId), 'kept while the folder cannot be written');
  assert.ok((await fsp.readdir(path.join(ws, 'context-updates', updateId, 'materials'))).some((n) => n.endsWith('.transcript.md')), 'the text stays in materials/');
  await fsp.rm(obstruction);
  await updates.get(updateId);
  const v1 = await v1Of(ws, id);
  assert.deepEqual(v1.originals!.map((o) => o.voices.length), [2, 2], 'installed on the retry, with its stretches');
  assert.equal(await readHandoff(ws, updateId), null, 'retired only now');
});

const keepFiles = async (w: string, u: string) => {
  const file = path.join(w, 'context-updates', u, 'update.md');
  const parsed = parseMarkdown(await fsp.readFile(file, 'utf-8'));
  (parsed.data as Record<string, unknown>)['keep_materials'] = true;
  await fsp.writeFile(file, stringifyMarkdown(parsed.content, parsed.data));
};

test('an update that keeps its files gives v1 its stretches, copies the recordings, and leaves its files alone', async (t) => {
  const { ws, id, updateId } = await reviewed(t, { beforeDone: keepFiles });
  const materials = path.join(ws, 'context-updates', updateId, 'materials');
  const before = (await fsp.readdir(materials)).sort();
  assert.deepEqual((await v1Of(ws, id)).originals!.map((o) => o.voices.length), [2, 2], 'nameable, and voices can be remembered');
  assert.equal(await readHandoff(ws, updateId), null, 'retired once the folder is there');
  await updates.get(updateId);
  assert.deepEqual((await fsp.readdir(materials)).sort(), before, 'opened again: every kept file is still there');
  // An own copy, not a link: editing the kept file must not change the reviewed recording under its hash.
  const kept = path.join(materials, `${id}-a.wav`);
  const reviewedAudio = path.join(ws, 'meetings', id, 'audio', `${id}-a.wav`);
  const was = sha(await fsp.readFile(reviewedAudio));
  await fsp.appendFile(kept, Buffer.from('edited'));
  assert.equal(sha(await fsp.readFile(reviewedAudio)), was);
});

test('a recording the handoff has speakers for that is missing now waits: no folder without its stretches', async (t) => {
  const aside = { from: '', to: '' };
  const { ws, id, updateId } = await reviewed(t, {
    beforeDone: async (w, u, m) => {
      await keepFiles(w, u);
      aside.from = path.join(w, 'context-updates', u, 'materials', `${m}-b.wav`);
      aside.to = path.join(w, `${m}-b.wav.aside`);
      await fsp.rename(aside.from, aside.to);
    },
  });
  assert.equal((await readFolder(ws, id)).state === 'ok', false, 'not written without it');
  assert.ok(await readHandoff(ws, updateId), 'the handoff is kept');
  await fsp.rename(aside.to, aside.from);
  await updates.get(updateId);
  assert.deepEqual((await v1Of(ws, id)).originals!.map((o) => o.voices.length), [2, 2], 'written once it is back, with its stretches');
  assert.equal(await readHandoff(ws, updateId), null);
});

test('stretches come only with consistent audio hashes, a known length and the transcript\'s own labels', async (t) => {
  const edit = (fn: (r: Record<string, unknown>[]) => void) => async (w: string, u: string) => {
    const file = path.join(w, 'context-updates', u, '.meeting-speakers.json');
    const raw = JSON.parse(await fsp.readFile(file, 'utf-8'));
    fn(raw.meetings[0].recordings);
    await fsp.writeFile(file, JSON.stringify(raw));
  };
  const cases: [string, (r: Record<string, unknown>[]) => void][] = [
    ['an audio hash that is not the recording\'s', (r) => { (r[0]!['audio'] as { sha256: string }).sha256 = 'e'.repeat(64); }],
    ['a stretch past the end of the recording', (r) => { (r[0]!['voices'] as { intervals: number[][] }[])[0]!.intervals = [[0.2, 30]]; }],
    ['a stretch within the handed-over length but past the end of the WAV itself', (r) => { (r[0]!['voices'] as { intervals: number[][] }[])[0]!.intervals = [[0.2, 5]]; }],
    ['a label the transcript does not have', (r) => { (r[0]!['voices'] as unknown[]).push({ label: 'Speaker 9', intervals: [[1, 2]], seconds: 1 }); }],
  ];
  for (const [what, fn] of cases) {
    const { ws, id } = await reviewed(t, { beforeDone: edit(fn) });
    assert.deepEqual((await v1Of(ws, id)).originals!.map((o) => o.voices.length), [0, 2], what);
  }
  // A WAV gives its own length: without one handed over, the header bounds the stretches.
  const { ws, id } = await reviewed(t, { beforeDone: edit((r) => { delete r[0]!['seconds']; }) });
  assert.deepEqual((await v1Of(ws, id)).originals!.map((o) => o.voices.length), [2, 2]);
});

test('a label only a stored stretch names, and a from that is not the recording, never pass as speech of that transcript', async (t) => {
  const { ws, id, a } = await reviewed(t);
  const manifestFile = path.join(ws, 'meetings', id, 'meeting.json');
  const raw = JSON.parse(await fsp.readFile(manifestFile, 'utf-8'));
  raw.versions[0].originals[0].voices.push({ label: 'Speaker 9', intervals: [[1, 2]], seconds: 1 });
  await fsp.writeFile(manifestFile, JSON.stringify(raw));
  await assert.rejects(history.nameOriginalSpeakers(id, 'v1', { recording: 'a.wav', transcript_sha256: a }, { 'Speaker 9': { name: 'Kim Park' } }), /no Speaker 9/);
  assert.ok(!(await history.detail(id)).originals[0]!.labels.some((l) => l.label === 'Speaker 9'));
  raw.versions[0].originals[0].from.sha256 = raw.versions[0].originals[1].from.sha256;
  raw.audio[0].sha256 = raw.versions[0].originals[1].from.sha256;
  await fsp.writeFile(manifestFile, JSON.stringify(raw));
  assert.deepEqual((await v1Of(ws, id)).originals![0]!.voices, [], 'audio whose hash is not the queued recording\'s gives no stretches');
});

test('a refused naming request changes nothing: malformed names, a dropped ref, another update\'s folder, a stale record', async (t) => {
  const { ws, id, a } = await reviewed(t);
  const manifestFile = path.join(ws, 'meetings', id, 'meeting.json');
  const raw = JSON.parse(await fsp.readFile(manifestFile, 'utf-8'));
  delete raw.versions[0].originals;
  await fsp.writeFile(manifestFile, JSON.stringify(raw));
  const bytes = await fsp.readFile(manifestFile, 'utf-8');
  const status = (code: number, pattern: RegExp) => (err: Error & { statusCode?: number }) => err.statusCode === code && pattern.test(err.message);
  const target = { version: 'v1', recording: 'a.wav', transcript_sha256: a };
  const seed = () => ({ source: { name: 'a.wav', sha256: 'b'.repeat(64) }, audio: null, transcript: `${id}-a.transcript.md`, transcript_sha256: a, names: [] });
  for (const names of [undefined, 'Speaker 1', [], { 'Speaker 1': 'Kim Park' }, { 'Speaker 1': { name: 'Kim Park', ref: 'GRP-0001' } }, { 'Speaker 1': { name: 7 } }]) {
    await assert.rejects(nameOriginalSpeakers(ws, id, target, names, seed), (err: Error & { statusCode?: number }) => err.statusCode === 400, JSON.stringify(names));
  }
  await assert.rejects(history.nameOriginalSpeakers(id, 'v1', { recording: 'a.wav', transcript_sha256: a }, undefined), status(400, /Invalid names/));
  await assert.rejects(nameOriginalSpeakers(ws, id, { ...target, update: 'CU-2026-0999' }, {}, seed), status(409, /another review/));
  const stale = () => ({ ...seed(), transcript_sha256: 'e'.repeat(64) });
  await assert.rejects(nameOriginalSpeakers(ws, id, { ...target, transcript_sha256: 'e'.repeat(64) }, {}, stale), status(409, /not the one kept/));
  assert.equal(await fsp.readFile(manifestFile, 'utf-8'), bytes, 'meeting.json is byte for byte as it was');
});

test('two recordings without kept audio sharing one transcript are each named by recording', async (t) => {
  const { ws, id, a } = await reviewed(t, { same: true, keep: false });
  const view = (await history.detail(id)).originals;
  assert.deepEqual(view.map((o) => [o.recording, o.file]), [['a.wav', `${id}-a.transcript.md`], ['b.wav', `${id}-a.transcript.md`]], 'one source on the page, two recordings to choose from');
  await history.nameOriginalSpeakers(id, 'v1', { recording: 'a.wav', transcript_sha256: a }, { 'Speaker 2': { name: 'Guest' } });
  await history.nameOriginalSpeakers(id, 'v1', { recording: 'b.wav', transcript_sha256: a }, { 'Speaker 1': null });
  assert.deepEqual((await v1Of(ws, id)).originals!.map((o) => [o.source.name, (o.names ?? []).map((n) => `${n.label}=${n.name}`)]), [
    ['a.wav', ['Speaker 1=Kim Park', 'Speaker 2=Guest']], ['b.wav', ['Speaker 2=Guest']],
  ]);
});

test('a folder or handoff that cannot be read now is retried, never installed without stretches nor retired', async (t) => {
  let failing = true;
  const real = fs.promises.readFile;
  const { ws, id, updateId } = await reviewed(t, {
    beforeDone: async () => {
      // The copied transcript cannot be read while the folder is written (a passing error).
      mock.method(fs.promises, 'readFile', (async (file: unknown, ...rest: unknown[]) => {
        if (failing && typeof file === 'string' && file.includes('.draft') && file.endsWith('.transcript.md')) throw Object.assign(new Error('EIO: fictional read error'), { code: 'EIO' });
        return (real as (...a: unknown[]) => Promise<unknown>).call(fs.promises, file, ...rest);
      }) as typeof fs.promises.readFile);
    },
  });
  t.after(() => mock.restoreAll());
  assert.equal((await readFolder(ws, id)).state, 'none', 'no folder without its speakers');
  assert.ok(await readHandoff(ws, updateId), 'the handoff stays');
  failing = false;
  await updates.get(updateId);
  assert.deepEqual((await v1Of(ws, id)).originals!.map((o) => o.voices.length), [2, 2], 'written whole on the next cleanup');
  assert.equal(await readHandoff(ws, updateId), null);
  // An update folder that cannot be resolved (a link) is an error, never "no handoff".
  const linked = path.join(ws, 'context-updates', 'CU-2026-0996');
  await fsp.mkdir(path.join(ws, 'elsewhere'));
  await fsp.symlink(path.join(ws, 'elsewhere'), linked);
  await assert.rejects(readHandoff(ws, 'CU-2026-0996'), /symbolic link|traversal/);
});

test('a kept recording that cannot be read now is retried, never installed without stretches', async (t) => {
  let failing = true;
  const real = fs.promises.open;
  const { ws, id, updateId } = await reviewed(t, {
    beforeDone: async () => {
      // The copied WAV's header cannot be read while the folder is written (a passing error, not a damaged file).
      mock.method(fs.promises, 'open', (async (file: unknown, ...rest: unknown[]) => {
        if (failing && typeof file === 'string' && file.includes('.draft') && file.endsWith('.wav')) throw Object.assign(new Error('EIO: fictional read error'), { code: 'EIO' });
        return (real as (...a: unknown[]) => Promise<unknown>).call(fs.promises, file, ...rest);
      }) as typeof fs.promises.open);
    },
  });
  t.after(() => mock.restoreAll());
  assert.equal((await readFolder(ws, id)).state, 'none', 'no folder without its speakers');
  assert.ok(await readHandoff(ws, updateId), 'the handoff stays');
  failing = false;
  await updates.get(updateId);
  assert.deepEqual((await v1Of(ws, id)).originals!.map((o) => o.voices.length), [2, 2], 'written whole on the next cleanup');
  assert.equal(await readHandoff(ws, updateId), null);
});
