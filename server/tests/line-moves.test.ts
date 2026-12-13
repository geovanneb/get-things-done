import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import { createHash } from 'node:crypto';
import { ContextUpdateService } from '../src/services/contextUpdateService';
import { MeetingDigestService } from '../src/services/meetingDigestService';
import { MeetingHistoryService } from '../src/services/meetingHistoryService';
import { MeetingTranscriptionService } from '../src/services/meetingTranscription';
import { SystemCleanupService } from '../src/services/systemCleanupService';
import { readFolder, type FolderVersion } from '../src/services/meetingFolder';
import { moveVersionLine, nameOriginalSpeakers, nameVersionSpeakers } from '../src/services/meetingVersions';
import { readHandoff } from '../src/services/speakerHandoff';
import { turnListStats } from '../src/utils/transcriptTurns';
import { labelsWithMoves, lineTextHash, MAX_LINE_MOVES, moveEffects, movesRevision, parseLineMoves, voicesWithMoves, withLineMove, writtenParts } from '../src/services/speakerData';
import { movesFor, suggestionsFor } from '../src/services/meetingDigestService';
import { VoiceprintService, VOICE_MODEL } from '../src/services/voiceprints/service';
import { VoiceprintStore } from '../src/services/voiceprints/store';
import { parseMarkdown, stringifyMarkdown } from '../src/utils/markdown';
import type { TranscriptionEngine } from '../src/services/transcription/engine';
import type { TranscriptionModelService } from '../src/services/transcriptionModels';
import type { StakeholderService } from '../src/services/stakeholderService';

/**
 * Moving one line of a transcript to another speaker, when speaker detection got that one line wrong: stored next to
 * the names of that exact source and bound to its transcript hash, never by editing the transcript; applied to the
 * labels, the names, the digest's account of who spoke and the clean stretches voices are remembered from. Fictional
 * data only.
 */

const sha = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');
const TEXT = '#1 [00:00:00 → 00:00:05] Speaker 1\n  Fictional words.\n\n#2 [00:00:05 → 00:00:09] Speaker 2\n  More fictional words.\n\n#3 [00:00:10 → 00:00:14] Speaker 1\n  Fictional again, said by someone else.\n';
const line = (index: number, text = TEXT) => { const p = writtenParts(text)[index]!; return { index, start: p.start, text_hash: lineTextHash(p.text) }; };

// ---- requests as the page sends them: with the fingerprint of the moves it saw ----------------------------------------

/** withLineMove as the page asks it: on the moves it saw. */
const wm = (text: string, moves: Parameters<typeof withLineMove>[1], request: Omit<Parameters<typeof withLineMove>[2], 'moves_revision'>) =>
  withLineMove(text, moves, { ...request, moves_revision: movesRevision(moves) });
const qMove = async (queue: MeetingDigestService, transcription: MeetingTranscriptionService, id: string, file: string, body: Record<string, unknown>) =>
  transcription.moveLine(id, file, { moves_revision: movesRevision(movesFor((await queue.loadMeeting(id)).files.find((f) => f.name === file)?.recording)), ...body });
const oMove = async (ws: string, id: string, body: Record<string, unknown>) => {
  const folder = await readFolder(ws, id);
  const v1 = folder.state === 'ok' ? folder.manifest.versions.find((v) => v.id === 'v1') : undefined;
  return history.moveOriginalLine(id, 'v1', { moves_revision: movesRevision(v1?.originals?.find((o) => o.source.name === body['recording'])?.moves ?? []), ...body });
};
const vMove = async (ws: string, id: string, target: { version: string; transcript_sha256: string }, body: Record<string, unknown>) => {
  const folder = await readFolder(ws, id);
  const v = folder.state === 'ok' ? folder.manifest.versions.find((x) => x.id === target.version) : undefined;
  return moveVersionLine(ws, id, target, { moves_revision: movesRevision(v?.speakers?.moves ?? []), ...body });
};

test('the line hash is the page\'s, and a move fits only the very line it was made on', () => {
  // The same fixed values the page's helper is checked against (ui/src/utils/lineMoves.test.ts).
  assert.equal(lineTextHash(''), '811c9dc5');
  assert.equal(lineTextHash('a'), 'e40c292c');
  assert.equal(lineTextHash(' Fictional   words. '), lineTextHash('Fictional words.'));
  const moved = wm(TEXT, [], { part: line(2), to: 'Speaker 2' });
  assert.ok('moves' in moved);
  assert.deepEqual(moved.moves, [{ index: 2, start: '00:00:10', text_hash: lineTextHash('Fictional again, said by someone else.'), from: 'Speaker 1', to: 'Speaker 2' }]);
  // New speaker: one above the highest label; it then is a label of the transcript.
  const fresh = wm(TEXT, [], { part: line(2), to: 'new' });
  assert.ok('moves' in fresh && fresh.to === 'Speaker 3');
  assert.deepEqual([...labelsWithMoves(TEXT, 'moves' in fresh ? fresh.moves : [])].sort(), ['Speaker 1', 'Speaker 2', 'Speaker 3']);
  // Back to its own label: the move is gone (undo).
  const back = wm(TEXT, 'moves' in moved ? moved.moves : [], { part: line(2), to: 'Speaker 1' });
  assert.ok('moves' in back && back.moves.length === 0);
  // Stale or wrong requests.
  assert.deepEqual(wm(TEXT, [], { part: { ...line(2), text_hash: '00000000' }, to: 'Speaker 2' }), { stale: 'This line changed meanwhile; look again' });
  assert.deepEqual(wm(TEXT, [], { part: { ...line(2), start: '00:00:11' }, to: 'Speaker 2' }), { stale: 'This line changed meanwhile; look again' });
  assert.deepEqual(wm(TEXT, [], { part: line(2), to: 'Speaker 7' }), { invalid: 'This transcript has no Speaker 7' });
  // A stored move that no longer fits the text (the words changed) makes no label.
  const changed = TEXT.replace('Fictional again', 'Other words');
  assert.deepEqual([...labelsWithMoves(changed, 'moves' in fresh ? fresh.moves : [])].sort(), ['Speaker 1', 'Speaker 2']);
  assert.deepEqual(parseLineMoves([{ index: 2, start: '00:00:10', text_hash: 'zz', from: 'Speaker 1', to: 'Speaker 2' }, { index: 1, start: '00:00:05', text_hash: '12345678', from: 'Speaker 2', to: 'Speaker 2' }]), [], 'damaged moves are left out');
});

test('a moved line\'s time is cut out of the old speaker\'s clean stretches and never added to the new one', () => {
  const voices = [{ label: 'Speaker 1', intervals: [[0.2, 4.8], [10.2, 13.8]] as [number, number][], seconds: 8.2 }, { label: 'Speaker 2', intervals: [[5.2, 8.8]] as [number, number][], seconds: 3.6 }];
  const moved = wm(TEXT, [], { part: line(2), to: 'Speaker 2' });
  assert.ok('moves' in moved);
  const after = voicesWithMoves(voices, TEXT, moved.moves);
  assert.deepEqual(after[0], { label: 'Speaker 1', intervals: [[0.2, 4.8]], seconds: 4.6 }, 'the moved line\'s 00:00:10–00:00:14 is gone from Speaker 1');
  assert.deepEqual(after[1], voices[1], 'Speaker 2 gets nothing it was not heard alone in');
  assert.deepEqual(voicesWithMoves(voices, TEXT, []), voices, 'without moves, as detected');
});

// ---- the queue ---------------------------------------------------------------------------------------------------

async function queued(t: { after: (fn: () => Promise<void>) => void }) {
  const ws = await fsp.mkdtemp(path.join(os.tmpdir(), 'gtd-line-moves-'));
  const previous = { ws: process.env.ESB_WORKSPACE_PATH, models: process.env.ESB_MODELS_PATH };
  process.env.ESB_WORKSPACE_PATH = ws;
  process.env.ESB_MODELS_PATH = path.join(ws, '.models');
  t.after(async () => {
    await MeetingTranscriptionService.settled();
    if (previous.ws === undefined) delete process.env.ESB_WORKSPACE_PATH; else process.env.ESB_WORKSPACE_PATH = previous.ws;
    if (previous.models === undefined) delete process.env.ESB_MODELS_PATH; else process.env.ESB_MODELS_PATH = previous.models;
    await fsp.rm(ws, { recursive: true, force: true });
  });
  for (const d of ['tasks/active', 'context-updates', '.situation-board/routines', 'stakeholders/people']) await fsp.mkdir(path.join(ws, d), { recursive: true });
  const queue = new MeetingDigestService();
  const m = await queue.createMeeting({ title: 'Fictional weekly sync', meeting_date: '2026-11-02' });
  await queue.addFile(m.id, 'call.wav', silentWav(15));
  await queue.addFile(m.id, 'call.transcript.md', Buffer.from(TEXT));
  const textSha = sha(TEXT);
  await queue.withQueue(async () => {
    const meeting = await queue.loadMeeting(m.id);
    meeting.files.find((f) => f.name === 'call.wav')!.recording = {
      status: 'done', transcript: 'call.transcript.md', transcript_sha256: textSha, seconds: 15,
      speaker_voices: { transcript_sha256: textSha, voices: [{ label: 'Speaker 1', intervals: [[0.2, 4.8], [10.2, 13.8]], seconds: 8.2 }, { label: 'Speaker 2', intervals: [[5.2, 8.8]], seconds: 3.6 }] },
    };
    await queue.saveMeeting(meeting);
  });
  return { ws, queue, id: m.id, textSha };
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

function fakes(gate?: { wait: Promise<void> | null; reached?: () => void }) {
  const calls: { intervals: unknown[] }[] = [];
  const models = {
    readSettings: async () => ({ model: 'whisper-large-v3-turbo', language: 'auto', speakers: true, recognize_voices: true }),
    installedPath: async () => '/fictional/models',
  } as unknown as TranscriptionModelService;
  const vector = new Array<number>(128).fill(0); vector[1] = 1;
  const engine = { embed: async (_wav: string, intervals: unknown[]) => {
    calls.push({ intervals });
    // A paused extraction: the test moves lines meanwhile, then lets it go on.
    if (gate?.wait) { gate.reached?.(); await gate.wait; }
    return intervals.map(() => vector);
  } } as unknown as TranscriptionEngine;
  const stakeholders = { listStakeholders: async () => [{ id: 'STK-0002', name: 'Kim Park' }, { id: 'STK-0003', name: 'Jo Lin' }] } as unknown as StakeholderService;
  return { models, engine, stakeholders, calls };
}

test('queue: a move is stored by the transcript hash, refused when stale, makes a new speaker nameable, and undoes', async (t) => {
  const { queue, id, textSha } = await queued(t);
  const transcription = new MeetingTranscriptionService(queue, fakes().models, {} as TranscriptionEngine);
  const before = await fsp.readFile(path.join(await queue.meetingFolder(id), 'call.transcript.md'));

  await assert.rejects(qMove(queue, transcription, id, 'call.wav', { transcript_sha256: 'f'.repeat(64), part: line(2), to: 'new' }), /changed meanwhile/);
  await assert.rejects(qMove(queue, transcription, id, 'call.wav', { transcript_sha256: textSha, part: { ...line(2), text_hash: '00000000' }, to: 'new' }), /line changed meanwhile/);
  await assert.rejects(qMove(queue, transcription, id, 'call.wav', { transcript_sha256: textSha, part: line(2), to: 'Speaker 9' }), /no Speaker 9/);
  await assert.rejects(transcription.nameSpeakers(id, 'call.wav', { transcript_sha256: textSha, names: { 'Speaker 3': { name: 'Guest' } } }), /no Speaker 3/, 'no Speaker 3 before the move');

  const moved = await qMove(queue, transcription, id, 'call.wav', { transcript_sha256: textSha, part: line(2), to: 'new' });
  assert.equal(moved.to, 'Speaker 3');
  assert.equal(moved.left, true);
  const r = moved.meeting.files.find((f) => f.name === 'call.wav')!.recording!;
  assert.equal(r.speaker_moves?.transcript_sha256, textSha);
  assert.deepEqual(r.speaker_moves?.moves.map((m) => [m.index, m.from, m.to]), [[2, 'Speaker 1', 'Speaker 3']]);
  assert.deepEqual(await fsp.readFile(path.join(await queue.meetingFolder(id), 'call.transcript.md')), before, 'the transcript file never changes');
  // The new speaker can be named now.
  await transcription.nameSpeakers(id, 'call.wav', { transcript_sha256: textSha, names: { 'Speaker 3': { name: 'Jo Lin', ref: 'STK-0003' } } });

  // Undo: back to its own speaker takes the move away.
  const undone = await qMove(queue, transcription, id, 'call.wav', { transcript_sha256: textSha, part: line(2), to: 'Speaker 1' });
  assert.equal(undone.left, false);
  assert.equal(undone.meeting.files.find((f) => f.name === 'call.wav')!.recording!.speaker_moves, undefined);
});

test('queue: Remember voice never reads a moved line\'s time as the old speaker\'s, and a sample that held it goes', async (t) => {
  const { ws, queue, id, textSha } = await queued(t);
  const store = new VoiceprintStore(() => path.join(ws, '.private-voices'));
  const f = fakes();
  const service = new VoiceprintService(store, f.engine, f.models, queue, f.stakeholders, () => ws);
  const transcription = new MeetingTranscriptionService(queue, f.models, {} as TranscriptionEngine);
  const src = { kind: 'queue' as const, meeting: id, file: 'call.wav', transcript_sha256: textSha };
  await transcription.nameSpeakers(id, 'call.wav', { transcript_sha256: textSha, names: { 'Speaker 1': { name: 'Kim Park', ref: 'STK-0002' } } });
  await service.remember({ source: src, label: 'Speaker 1', consent: true, consent_ref: 'STK-0002' });
  assert.deepEqual(f.calls[0]!.intervals, [{ start: 0.2, end: 4.8 }, { start: 10.2, end: 13.8 }], 'before the move, both stretches');

  const moved = await qMove(queue, transcription, id, 'call.wav', { transcript_sha256: textSha, part: line(2), to: 'Speaker 2' });
  await service.afterLineMove(src, moved);
  // The sample that held the moved line was taken again from what is left, without the line, and replaced the old one.
  const samples = (await store.read(ws, 'STK-0002'))!.samples;
  assert.equal(samples.length, 1);
  assert.equal(samples[0]!.seconds, 4.6, 'only the stretch without the moved line');
  assert.deepEqual(f.calls[1]!.intervals, [{ start: 0.2, end: 4.8 }], 'the moved line\'s time is never read as Speaker 1');
  await service.remember({ source: src, label: 'Speaker 1' });
  assert.deepEqual(f.calls[2]!.intervals, [{ start: 0.2, end: 4.8 }]);
  // Without a remembered voice to take again (Speaker 1 unnamed), a sample that held the line just goes.
  await store.forget(ws, 'STK-0002');
  await store.addSample(ws, { ref: 'STK-0003', name: 'Jo Lin', model: VOICE_MODEL, consent: { version: 1, person: 'Jo Lin', recorded_by: 'tester', at: new Date().toISOString() }, expect: await store.snapshot(ws, 'STK-0003'),
    sample: { embedding: new Array<number>(128).fill(0).map((_, i) => (i === 1 ? 1 : 0)), seconds: 8.2, source: { kind: 'queue', meeting: id, file: 'call.wav', audio_sha256: (await queue.loadMeeting(id)).files.find((x) => x.name === 'call.wav')!.sha256, transcript_sha256: textSha, label: 'Speaker 1' }, at: new Date().toISOString() },
    stillConfirmed: async () => true });
  await transcription.nameSpeakers(id, 'call.wav', { transcript_sha256: textSha, names: { 'Speaker 1': null } });
  await qMove(queue, transcription, id, 'call.wav', { transcript_sha256: textSha, part: line(2), to: 'Speaker 1' });
  const again = await qMove(queue, transcription, id, 'call.wav', { transcript_sha256: textSha, part: line(2), to: 'Speaker 2' });
  await service.afterLineMove(src, again);
  assert.equal(await store.read(ws, 'STK-0003'), null, 'the sample that held the moved line is gone');
  // Speaker 2 is not given the moved line's time either.
  await transcription.nameSpeakers(id, 'call.wav', { transcript_sha256: textSha, names: { 'Speaker 2': { name: 'Jo Lin', ref: 'STK-0003' } } });
  await service.remember({ source: src, label: 'Speaker 2', consent: true, consent_ref: 'STK-0003' });
  assert.deepEqual(f.calls[3]!.intervals, [{ start: 5.2, end: 8.8 }]);
});

// ---- reviewed meetings --------------------------------------------------------------------------------------------

const updates = new ContextUpdateService();
const history = new MeetingHistoryService();

/** A meeting whose line 3 was moved to a new speaker in the queue, digested, confirmed and reviewed with its text kept. */
async function reviewed(t: { after: (fn: () => Promise<void> | void) => void }, options: {
  keep?: boolean; moveInQueue?: boolean;
  beforeDigest?: (ws: string, id: string, queue: MeetingDigestService, transcription: MeetingTranscriptionService, textSha: string) => Promise<void>;
  beforeDone?: (ws: string, updateId: string) => Promise<void>;
} = {}) {
  const ws = await fsp.mkdtemp(path.join(os.tmpdir(), 'gtd-line-moves-held-'));
  const previous = { ws: process.env.ESB_WORKSPACE_PATH, models: process.env.ESB_MODELS_PATH };
  process.env.ESB_WORKSPACE_PATH = ws;
  process.env.ESB_MODELS_PATH = path.join(ws, '.models');
  t.after(async () => {
    await MeetingTranscriptionService.settled();
    if (previous.ws === undefined) delete process.env.ESB_WORKSPACE_PATH; else process.env.ESB_WORKSPACE_PATH = previous.ws;
    if (previous.models === undefined) delete process.env.ESB_MODELS_PATH; else process.env.ESB_MODELS_PATH = previous.models;
    await fsp.rm(ws, { recursive: true, force: true });
  });
  for (const d of ['tasks/active', 'tasks/archive', 'context-updates', '.situation-board/routines', '.situation-board/trash', '.models', 'stakeholders/people']) await fsp.mkdir(path.join(ws, d), { recursive: true });
  await fsp.writeFile(path.join(ws, '.models', 'settings.json'), JSON.stringify({ keep_recordings: options.keep ?? true }));
  await new SystemCleanupService().update({ meetings: { keep_text: true } });
  const queue = new MeetingDigestService();
  const m = await queue.createMeeting({ title: 'Fictional design review', meeting_date: '2026-11-03' });
  await queue.addFile(m.id, 'a.wav', silentWav(15));
  await queue.addFile(m.id, 'a.transcript.md', Buffer.from(TEXT));
  const textSha = sha(TEXT);
  await queue.withQueue(async () => {
    const meeting = await queue.loadMeeting(m.id);
    meeting.files.find((f) => f.name === 'a.wav')!.recording = {
      status: 'done', transcript: 'a.transcript.md', transcript_sha256: textSha, seconds: 15,
      speaker_names: { transcript_sha256: textSha, names: [{ label: 'Speaker 1', name: 'Kim Park', ref: 'STK-0002' }] },
      speaker_voices: { transcript_sha256: textSha, voices: [{ label: 'Speaker 1', intervals: [[0.2, 4.8], [10.2, 13.8]], seconds: 8.2 }, { label: 'Speaker 2', intervals: [], seconds: 0 }] },
    };
    await queue.saveMeeting(meeting);
  });
  const transcription = new MeetingTranscriptionService(queue, fakes().models, {} as TranscriptionEngine);
  if (options.moveInQueue ?? true) {
    await qMove(queue, transcription, m.id, 'a.wav', { transcript_sha256: textSha, part: line(2), to: 'new' });
    await transcription.nameSpeakers(m.id, 'a.wav', { transcript_sha256: textSha, names: { 'Speaker 3': { name: 'Jo Lin', ref: 'STK-0003' } } });
  }
  if (options.beforeDigest) await options.beforeDigest(ws, m.id, queue, transcription, textSha);
  await queue.queue(m.id);
  const run = await queue.runNow(new Date('2026-11-03T18:00:00'));
  assert.equal(run.status, 'ok', run.message);
  const updateId = run.context_update!;
  const file = path.join(ws, 'context-updates', updateId, 'update.md');
  const list = await fsp.readFile(path.join(ws, 'context-updates', updateId, 'materials', 'meetings.md'), 'utf-8');
  const parsed = parseMarkdown(await fsp.readFile(file, 'utf-8'));
  Object.assign(parsed.data as Record<string, unknown>, {
    status: 'in_review',
    meeting_records: [{ id: 'M-01', title: 'Fictional design review', meeting_date: '2026-11-03', meeting: m.id, source: `${m.id}-a.transcript.md`, attendees: [{ name: 'Kim Park' }], decisions: ['Fictional decision'] }],
  });
  await fsp.writeFile(file, stringifyMarkdown(parsed.content, parsed.data));
  const revision = (await updates.get(updateId)).meeting_records[0]!.revision;
  await updates.saveMeetingRecords(updateId, { 'M-01': { confirmation: 'confirmed', revision } });
  // What each path carries before the review is done, pinned on its own: the private handoff, and the update's record.
  const handed = await readHandoff(ws, updateId);
  const recorded = (await updates.get(updateId)).digest_meetings[0]!.recordings![0]!;
  const brief = await fsp.readFile(file, 'utf-8');
  if (options.beforeDone) await options.beforeDone(ws, updateId);
  await updates.close(updateId);
  return { ws, id: m.id, updateId, textSha, list, handed, recorded, brief };
}

const v1Of = async (ws: string, id: string): Promise<FolderVersion> => {
  const folder = await readFolder(ws, id);
  assert.equal(folder.state, 'ok');
  return (folder as { manifest: { versions: FolderVersion[] } }).manifest.versions.find((v) => v.id === 'v1')!;
};

test('a line moved in the queue reaches the digest\'s agent and the reviewed meeting, where it can be moved again or back', async (t) => {
  const { ws, id, textSha, list } = await reviewed(t);
  // The digest's agent is told who said that line, next to the names: it counts for its new speaker.
  // The line is named by its header as written: unambiguous, and the transcript's own #3.
  assert.match(list, /lines_moved_by_user: \[".*a\.transcript\.md: the line \\"#3 \[00:00:10 → 00:00:14\]\\" is Speaker 3, not Speaker 1"\]/);
  assert.match(list, /speakers_named_by_user: \[.*Speaker 3 = Jo Lin \(STK-0003\)/);

  // v1 keeps the move and the name of the new speaker, bound to the transcript.
  const original = (await v1Of(ws, id)).originals!.find((o) => o.source.name === 'a.wav')!;
  assert.deepEqual(original.moves?.map((m) => [m.index, m.from, m.to]), [[2, 'Speaker 1', 'Speaker 3']]);
  assert.ok(original.names?.some((n) => n.label === 'Speaker 3' && n.ref === 'STK-0003'), 'the new speaker\'s name survives the review');
  const bytes = await fsp.readFile(path.join(ws, 'meetings', id, 'v1', `${id}-a.transcript.md`));
  assert.equal(sha(bytes), textSha, 'the transcript bytes are as they were');

  // The page sees the new label, the move, and Speaker 1's clean speech without the moved line.
  const view = (await history.detail(id)).originals.find((o) => o.recording === 'a.wav')!;
  assert.deepEqual(view.labels.map((l) => [l.label, l.seconds]), [['Speaker 1', 4.6], ['Speaker 2', 0], ['Speaker 3', 0]]);
  assert.deepEqual(view.moves?.map((m) => m.to), ['Speaker 3']);

  // Stale and wrong requests are refused; nothing changes.
  const target = { recording: 'a.wav', transcript_sha256: textSha };
  await assert.rejects(oMove(ws, id, { ...target, transcript_sha256: 'f'.repeat(64), part: line(2), to: 'Speaker 2' }), /changed meanwhile/);
  await assert.rejects(oMove(ws, id, { ...target, part: { ...line(2), start: '00:00:11' }, to: 'Speaker 2' }), /line changed meanwhile/);
  // On to Speaker 2, then back (undo): naming Speaker 3 stays possible only while a line counts for it.
  await oMove(ws, id, { ...target, part: line(2), to: 'Speaker 2' });
  await assert.rejects(nameOriginalSpeakers(ws, id, { version: 'v1', ...target }, { 'Speaker 3': { name: 'Guest' } }, () => null), /no Speaker 3/);
  const back = await oMove(ws, id, { ...target, part: line(2), to: 'Speaker 1' });
  assert.equal(back.original.moves, undefined);
  assert.deepEqual((await history.detail(id)).originals[0]!.labels.map((l) => l.label), ['Speaker 1', 'Speaker 2']);

  // Read-only where naming is: a deleted meeting refuses it.
  await history.remove(id);
  await assert.rejects(oMove(ws, id, { ...target, part: line(2), to: 'Speaker 2' }), /deleted/);
});

test('a Transcribe again version keeps its own moves, refused when stale or for a version without speakers', async (t) => {
  const { ws, id } = await reviewed(t);
  // A Transcribe again version, made by hand: its own transcript (the same words) and speakers.
  const folder = await readFolder(ws, id);
  assert.equal(folder.state, 'ok');
  const ok = folder as Extract<typeof folder, { state: 'ok' }>;
  const name = 'v2.transcript.md';
  await fsp.mkdir(path.join(ok.dir, 'v2'));
  await fsp.writeFile(path.join(ok.dir, 'v2', name), TEXT);
  const textSha = sha(TEXT);
  const audio = ok.manifest.audio[0]!;
  const manifest = {
    ...ok.manifest, versions: [...ok.manifest.versions, {
      id: 'v2', at: new Date().toISOString(), made_from: 'transcription', files: [{ name, sha256: textSha }], model: 'fictional', language: 'en', from: audio,
      speakers: { transcript: name, transcript_sha256: textSha, voices: [{ label: 'Speaker 1', intervals: [[0.2, 4.8], [10.2, 13.8]], seconds: 8.2 }, { label: 'Speaker 2', intervals: [[5.2, 8.8]], seconds: 3.6 }] },
    }],
  };
  await fsp.writeFile(path.join(ok.dir, 'meeting.json'), JSON.stringify(manifest));

  await assert.rejects(vMove(ws, id, { version: 'v2', transcript_sha256: 'f'.repeat(64) }, { part: line(0), to: 'Speaker 2' }), /changed meanwhile/);
  await assert.rejects(vMove(ws, id, { version: 'v1', transcript_sha256: textSha }, { part: line(0), to: 'Speaker 2' }), /not told apart/);
  await assert.rejects(vMove(ws, id, { version: 'v2', transcript_sha256: textSha }, { part: line(0), to: 'Speaker 2 ' }), /Invalid speaker/);
  const moved = await vMove(ws, id, { version: 'v2', transcript_sha256: textSha }, { part: line(2), to: 'new' });
  assert.deepEqual(moved.moved, { from: 'Speaker 1', to: 'Speaker 3', left: true, index: 2 });
  assert.deepEqual(moved.version.speakers?.moves?.map((m) => m.to), ['Speaker 3']);
  await nameVersionSpeakers(ws, id, { version: 'v2', transcript_sha256: textSha }, { 'Speaker 3': { name: 'Jo Lin', ref: 'STK-0003' } });
  const view = (await history.detail(id)).versions.find((v) => v.id === 'v2')!.speakers!;
  assert.deepEqual(view.labels.map((l) => [l.label, l.seconds, l.can_remember]), [['Speaker 1', 4.6, true], ['Speaker 2', 3.6, true], ['Speaker 3', 0, false]]);
  // v1 is untouched by v2's move.
  assert.deepEqual((await v1Of(ws, id)).originals![0]!.moves?.map((m) => m.to), ['Speaker 3']);
});

// ---- review findings ---------------------------------------------------------------------------------------------

const UNLABELLED = '```text\n#1 [00:00:00 → 00:00:05] Speaker 1\n  One.\n\n#2 [00:00:05 → 00:00:06] (no speaker label)\n  Hmm.\n\n#3 [00:00:06 → 00:00:09] Speaker 2\n  Two.\n```\n';

test('an unlabelled part is a part of its own: the lines around it can be moved, it cannot', () => {
  const parts = writtenParts(UNLABELLED);
  assert.deepEqual(parts.map((p) => [p.index, p.speaker, p.text, p.head]), [[0, 'Speaker 1', 'One.', '#1 [00:00:00 → 00:00:05]'], [1, null, 'Hmm.', '#2 [00:00:05 → 00:00:06]'], [2, 'Speaker 2', 'Two.', '#3 [00:00:06 → 00:00:09]']]);
  const after = wm(UNLABELLED, [], { part: line(2, UNLABELLED), to: 'Speaker 1' });
  assert.ok('moves' in after && after.moves[0]!.index === 2, 'the line after the unlabelled part moves');
  assert.ok('moves' in wm(UNLABELLED, [], { part: line(0, UNLABELLED), to: 'Speaker 2' }), 'and the one before it');
  assert.deepEqual(wm(UNLABELLED, [], { part: line(1, UNLABELLED), to: 'Speaker 2' }), { invalid: 'This line has no speaker to move from' });
});

test('stored moves, stretches and limits are checked exactly', () => {
  const move = { ...line(2), from: 'Speaker 1', to: 'Speaker 3' };
  // A stored move whose label is not the line's makes no label and cuts nothing.
  assert.deepEqual([...labelsWithMoves(TEXT, [{ ...move, from: 'Speaker 2' }])].sort(), ['Speaker 1', 'Speaker 2']);
  const voices = [{ label: 'Speaker 1', intervals: [[0.2, 4.8], [10.2, 14.5]] as [number, number][], seconds: 8.9 }];
  assert.deepEqual(voicesWithMoves(voices, TEXT, [{ ...move, from: 'Speaker 2' }]), voices);
  // A stretch running half a second past the line's clock end is still cut (the clock is whole seconds).
  assert.deepEqual(voicesWithMoves(voices, TEXT, [move])[0]!.intervals, [[0.2, 4.8]]);
  // A piece left shorter than a sample goes.
  const short = [{ label: 'Speaker 1', intervals: [[8, 16]] as [number, number][], seconds: 8 }];
  assert.deepEqual(voicesWithMoves(short, TEXT, [move])[0]!.intervals, [], '8–9 s and 15–16 s are too short to be a sample');
  assert.deepEqual(parseLineMoves([move, { ...move, to: 'Speaker 2' }]).map((m) => m.to), ['Speaker 3'], 'one move per line');
  // At most MAX_LINE_MOVES moved lines.
  const clock = (n: number) => new Date(n * 1000).toISOString().slice(11, 19);
  const big = Array.from({ length: MAX_LINE_MOVES + 1 }, (_, i) => `#${i + 1} [${clock(i * 2)} → ${clock(i * 2 + 1)}] Speaker ${i % 2 ? 2 : 1}\n  Fictional ${i}.`).join('\n\n');
  const many = writtenParts(big).slice(0, MAX_LINE_MOVES).map((p) => ({ index: p.index, start: p.start, text_hash: lineTextHash(p.text), from: p.speaker!, to: p.speaker === 'Speaker 1' ? 'Speaker 2' : 'Speaker 1' }));
  assert.deepEqual(wm(big, many, { part: line(MAX_LINE_MOVES, big), to: 'Speaker 2' }), { invalid: `At most ${MAX_LINE_MOVES} lines can be moved in one transcript` });
  // The effects on the voices: a label left without speech, and the labels a moved line touches.
  const both = [{ label: 'Speaker 1', intervals: [[10.2, 13.8]] as [number, number][], seconds: 3.6 }, { label: 'Speaker 2', intervals: [[5.2, 8.8]] as [number, number][], seconds: 3.6 }];
  assert.deepEqual(moveEffects(both, TEXT, [move]), { silent: ['Speaker 1'], touched: ['Speaker 1'] });
});

test('queue: undoing a move drops the new speaker\'s name, and a later new speaker starts unnamed', async (t) => {
  const { queue, id, textSha } = await queued(t);
  const transcription = new MeetingTranscriptionService(queue, fakes().models, {} as TranscriptionEngine);
  await qMove(queue, transcription, id, 'call.wav', { transcript_sha256: textSha, part: line(2), to: 'new' });
  await transcription.nameSpeakers(id, 'call.wav', { transcript_sha256: textSha, names: { 'Speaker 1': { name: 'Kim Park' }, 'Speaker 3': { name: 'Jo Lin', ref: 'STK-0003' } } });
  const undone = await qMove(queue, transcription, id, 'call.wav', { transcript_sha256: textSha, part: line(2), to: 'Speaker 1' });
  assert.deepEqual(undone.meeting.files.find((f) => f.name === 'call.wav')!.recording!.speaker_names?.names.map((n) => n.label), ['Speaker 1'], 'Speaker 3 has no line, so no name');
  const again = await qMove(queue, transcription, id, 'call.wav', { transcript_sha256: textSha, part: line(0), to: 'new' });
  assert.equal(again.to, 'Speaker 3');
  assert.ok(!again.meeting.files.find((f) => f.name === 'call.wav')!.recording!.speaker_names?.names.some((n) => n.label === 'Speaker 3'), 'the new speaker is nobody yet');
});

test('queue: a transcript changed on disk is refused; a label left without speech loses Remember voice and its suggestion', async (t) => {
  const { queue, id, textSha } = await queued(t);
  const transcription = new MeetingTranscriptionService(queue, fakes().models, {} as TranscriptionEngine);
  await queue.withQueue(async () => {
    const meeting = await queue.loadMeeting(id);
    meeting.files.find((f) => f.name === 'call.wav')!.recording!.speaker_suggestions = { transcript_sha256: textSha, model_sha256: VOICE_MODEL.sha256, items: [{ label: 'Speaker 1', ref: 'STK-0002', score: 0.9 }, { label: 'Speaker 2', ref: 'STK-0003', score: 0.9 }] };
    await queue.saveMeeting(meeting);
  });
  const file = path.join(await queue.meetingFolder(id), 'call.transcript.md');
  await fsp.writeFile(file, TEXT.replace('Fictional words.', 'Changed words.'));
  await assert.rejects(qMove(queue, transcription, id, 'call.wav', { transcript_sha256: textSha, part: line(2), to: 'Speaker 2' }), /changed on disk/);
  await fsp.writeFile(file, TEXT);
  // Speaker 2's only line goes to Speaker 1: its clean speech is gone.
  const moved = await qMove(queue, transcription, id, 'call.wav', { transcript_sha256: textSha, part: line(1), to: 'Speaker 1' });
  const r = moved.meeting.files.find((f) => f.name === 'call.wav')!.recording!;
  assert.deepEqual([r.speaker_moves?.silent, r.speaker_moves?.touched], [['Speaker 2'], ['Speaker 2']]);
  assert.deepEqual(suggestionsFor(r).map((x) => x.label), ['Speaker 1'], 'no suggestion that may rest on the moved line');
  await assert.rejects(transcription.nameSpeakers(id, 'call.wav', { transcript_sha256: textSha, names: { 'Speaker 2': { name: 'Jo Lin', ref: 'STK-0003' } } }, { label: 'Speaker 2', ref: 'STK-0003', model_sha256: VOICE_MODEL.sha256 }), /no longer there/);
});

test('a moved line never adds a voice sample where there was none of that recording and speaker', async (t) => {
  const { ws, queue, id, textSha } = await queued(t);
  const store = new VoiceprintStore(() => path.join(ws, '.private-voices'));
  const f = fakes();
  const service = new VoiceprintService(store, f.engine, f.models, queue, f.stakeholders, () => ws);
  const transcription = new MeetingTranscriptionService(queue, f.models, {} as TranscriptionEngine);
  // Kim's voice is remembered from another meeting only; here Speaker 1 is named Kim, but no sample was taken.
  const vector = new Array<number>(128).fill(0); vector[1] = 1;
  await store.addSample(ws, { ref: 'STK-0002', name: 'Kim Park', model: VOICE_MODEL, consent: { version: 1, person: 'Kim Park', recorded_by: 'tester', at: new Date().toISOString() }, expect: await store.snapshot(ws, 'STK-0002'),
    sample: { embedding: vector, seconds: 9, source: { kind: 'queue', meeting: 'MQ-2026-0099', file: 'other.wav', audio_sha256: 'b'.repeat(64), transcript_sha256: 'a'.repeat(64), label: 'Speaker 1' }, at: new Date().toISOString() },
    stillConfirmed: async () => true });
  await transcription.nameSpeakers(id, 'call.wav', { transcript_sha256: textSha, names: { 'Speaker 1': { name: 'Kim Park', ref: 'STK-0002' } } });
  const moved = await qMove(queue, transcription, id, 'call.wav', { transcript_sha256: textSha, part: line(2), to: 'Speaker 2' });
  await service.afterLineMove({ kind: 'queue', meeting: id, file: 'call.wav', transcript_sha256: textSha }, moved);
  assert.deepEqual((await store.read(ws, 'STK-0002'))!.samples.map((x) => x.source.meeting), ['MQ-2026-0099'], 'no sample of this meeting appeared');
  assert.equal(f.calls.length, 0, 'the recording was never read');
});

test('each path carries the moves on its own, versions answer left only when a line leaves its speaker, and Remember on v1 skips the moved line', async (t) => {
  const { ws, id, textSha, handed, recorded, brief } = await reviewed(t);
  assert.deepEqual(handed?.meetings[0]!.recordings[0]!.moves?.map((m) => [m.index, m.to]), [[2, 'Speaker 3']], 'the handoff holds the move');
  assert.deepEqual(recorded.speaker_moves?.map((m) => [m.index, m.to, m.line]), [[2, 'Speaker 3', '#3 [00:00:10 → 00:00:14]']], 'so does the update\'s record');
  assert.match(brief, /`lines_moved_by_user` say a transcript line was said by another speaker/);
  assert.match(brief, /not a new attendee by itself/);

  // The new speaker is nameable on v1 while its line counts for it.
  await nameOriginalSpeakers(ws, id, { version: 'v1', recording: 'a.wav', transcript_sha256: textSha }, { 'Speaker 3': { name: 'Guest' } }, () => null);
  const target = { recording: 'a.wav', transcript_sha256: textSha };
  const on = await oMove(ws, id, { ...target, part: line(2), to: 'Speaker 2' });
  assert.equal(on.moved.left, false, 'moving on is not leaving its speaker again');
  assert.ok(!on.original.names?.some((n) => n.label === 'Speaker 3'), 'Speaker 3 has no line any more, so no name');
  const back = await oMove(ws, id, { ...target, part: line(2), to: 'Speaker 1' });
  assert.equal(back.moved.left, false);
  const away = await oMove(ws, id, { ...target, part: line(2), to: 'Speaker 2' });
  assert.equal(away.moved.left, true);

  // Remember voice on the reviewed original never reads the moved line's time as Speaker 1's.
  const store = new VoiceprintStore(() => path.join(ws, '.private-voices'));
  const f = fakes();
  const service = new VoiceprintService(store, f.engine, f.models, new MeetingDigestService(), f.stakeholders, () => ws);
  await service.remember({ source: { kind: 'folder', meeting: id, version: 'v1', recording: 'a.wav', transcript_sha256: textSha }, label: 'Speaker 1', consent: true, consent_ref: 'STK-0002' });
  assert.deepEqual(f.calls[0]!.intervals, [{ start: 0.2, end: 4.8 }]);
});

// ---- second review ---------------------------------------------------------------------------------------------------

/** Changes a meeting folder's meeting.json by hand, as an older version of the app would have saved it. */
async function editManifest(ws: string, id: string, change: (m: { versions: FolderVersion[] }) => void) {
  const file = path.join(ws, 'meetings', id, 'meeting.json');
  const manifest = JSON.parse(await fsp.readFile(file, 'utf-8')) as { versions: FolderVersion[] };
  change(manifest);
  await fsp.writeFile(file, JSON.stringify(manifest));
}

const vector1 = () => { const v = new Array<number>(128).fill(0); v[1] = 1; return v; };

test('a sample taken in the queue goes when its line moves on the reviewed meeting, even without kept stretches', async (t) => {
  const store = { current: null as VoiceprintStore | null };
  const { ws, id, textSha } = await reviewed(t, {
    keep: false, moveInQueue: false,
    beforeDigest: async (w, mid, queue, transcription, sha256) => {
      const f = fakes();
      store.current = new VoiceprintStore(() => path.join(w, '.private-voices'));
      await queue.withQueue(async () => {
        const meeting = await queue.loadMeeting(mid);
        meeting.files.find((x) => x.name === 'a.wav')!.recording!.speaker_voices = { transcript_sha256: sha256, voices: [{ label: 'Speaker 1', intervals: [[0.2, 4.8], [10.2, 13.8]], seconds: 8.2 }] };
        await queue.saveMeeting(meeting);
      });
      const service = new VoiceprintService(store.current, f.engine, f.models, queue, f.stakeholders, () => w);
      await service.remember({ source: { kind: 'queue', meeting: mid, file: 'a.wav', transcript_sha256: sha256 }, label: 'Speaker 1', consent: true, consent_ref: 'STK-0002' });
      // A second recording's sample of the same person, which must stay.
      await store.current.addSample(w, { ref: 'STK-0002', name: 'Kim Park', model: VOICE_MODEL, consent: null, expect: await store.current.snapshot(w, 'STK-0002'),
        sample: { embedding: vector1(), seconds: 9, source: { kind: 'queue', meeting: 'MQ-2026-0099', file: 'other.wav', audio_sha256: 'b'.repeat(64), transcript_sha256: 'a'.repeat(64), label: 'Speaker 1' }, at: new Date().toISOString() },
        stillConfirmed: async () => true });
    },
  });
  const original = (await v1Of(ws, id)).originals![0]!;
  assert.deepEqual(original.voices, [], 'no stretches: the recording was not kept');
  const moved = await oMove(ws, id, { recording: 'a.wav', transcript_sha256: textSha, part: line(2), to: 'Speaker 2' });
  const f = fakes();
  await new VoiceprintService(store.current!, f.engine, f.models, new MeetingDigestService(), f.stakeholders, () => ws)
    .afterLineMove({ kind: 'folder', meeting: id, version: 'v1', recording: 'a.wav', transcript_sha256: textSha }, moved.moved);
  assert.deepEqual((await store.current!.read(ws, 'STK-0002'))!.samples.map((x) => x.source.meeting), ['MQ-2026-0099'], 'the queue sample went; the other recording\'s stayed');
});

test('a Remember voice paused while a line moves away saves nothing', async (t) => {
  const { ws, queue, id, textSha } = await queued(t);
  let release!: () => void;
  let reached!: () => void;
  const atEmbed = new Promise<void>((r) => { reached = r; });
  const gate = { wait: new Promise<void>((r) => { release = r; }) as Promise<void> | null, reached };
  const f = fakes(gate);
  const store = new VoiceprintStore(() => path.join(ws, '.private-voices'));
  const service = new VoiceprintService(store, f.engine, f.models, queue, f.stakeholders, () => ws);
  const transcription = new MeetingTranscriptionService(queue, f.models, {} as TranscriptionEngine);
  const src = { kind: 'queue' as const, meeting: id, file: 'call.wav', transcript_sha256: textSha };
  await transcription.nameSpeakers(id, 'call.wav', { transcript_sha256: textSha, names: { 'Speaker 1': { name: 'Kim Park', ref: 'STK-0002' } } });
  const remembering = service.remember({ source: src, label: 'Speaker 1', consent: true, consent_ref: 'STK-0002' });
  await atEmbed;
  const moved = await qMove(queue, transcription, id, 'call.wav', { transcript_sha256: textSha, part: line(2), to: 'Speaker 2' });
  await service.afterLineMove(src, moved);
  release();
  await assert.rejects(remembering, /changed meanwhile|nothing was saved/);
  assert.equal(await store.read(ws, 'STK-0002'), null, 'no sample with the moved line\'s time landed');
});

test('a delayed retake never puts back a sample removed meanwhile, and two quick moves leave one current sample', async (t) => {
  const { ws, queue, id, textSha } = await queued(t);
  const gate: { wait: Promise<void> | null; reached?: () => void } = { wait: null };
  const f = fakes(gate);
  const store = new VoiceprintStore(() => path.join(ws, '.private-voices'));
  const service = new VoiceprintService(store, f.engine, f.models, queue, f.stakeholders, () => ws);
  const transcription = new MeetingTranscriptionService(queue, f.models, {} as TranscriptionEngine);
  const src = { kind: 'queue' as const, meeting: id, file: 'call.wav', transcript_sha256: textSha };
  await transcription.nameSpeakers(id, 'call.wav', { transcript_sha256: textSha, names: { 'Speaker 1': { name: 'Kim Park', ref: 'STK-0002' } } });
  await service.remember({ source: src, label: 'Speaker 1', consent: true, consent_ref: 'STK-0002' });
  const other = { embedding: vector1(), seconds: 9, source: { kind: 'queue' as const, meeting: 'MQ-2026-0099', file: 'other.wav', audio_sha256: 'b'.repeat(64), transcript_sha256: 'a'.repeat(64), label: 'Speaker 1' }, at: new Date().toISOString() };
  await store.addSample(ws, { ref: 'STK-0002', name: 'Kim Park', model: VOICE_MODEL, consent: null, expect: await store.snapshot(ws, 'STK-0002'), sample: other, stillConfirmed: async () => true });

  // The user removes this meeting's sample while the retake reads the recording: it is not put back.
  let release!: () => void;
  gate.wait = new Promise<void>((r) => { release = r; });
  const atEmbed = new Promise<void>((r) => { gate.reached = r; });
  const moved = await qMove(queue, transcription, id, 'call.wav', { transcript_sha256: textSha, part: line(2), to: 'Speaker 2' });
  const retake = service.afterLineMove(src, moved);
  await atEmbed;
  const mine = (await service.detail('STK-0002')).samples.find((x) => x.meeting === id)!;
  await service.removeSample('STK-0002', mine.key);
  gate.wait = null;
  release();
  await retake;
  assert.deepEqual((await store.read(ws, 'STK-0002'))!.samples.map((x) => x.source.meeting), ['MQ-2026-0099'], 'the removed sample stays removed');

  // Two retakes of the same move at once (two windows): the slower one never deletes the newer sample.
  await qMove(queue, transcription, id, 'call.wav', { transcript_sha256: textSha, part: line(2), to: 'Speaker 1' });
  await service.remember({ source: src, label: 'Speaker 1' });
  let releaseA!: () => void;
  gate.wait = new Promise<void>((r) => { releaseA = r; });
  const atA = new Promise<void>((r) => { gate.reached = r; });
  const away = await qMove(queue, transcription, id, 'call.wav', { transcript_sha256: textSha, part: line(2), to: 'Speaker 2' });
  const a = service.afterLineMove(src, away);
  await atA;
  gate.wait = null;
  await service.afterLineMove(src, away);
  releaseA();
  await a;
  const samples = (await store.read(ws, 'STK-0002'))!.samples.filter((x) => x.source.meeting === id);
  assert.equal(samples.length, 1, 'one sample of this recording and speaker, never none');
  assert.equal(samples[0]!.seconds, 4.6, 'taken without the moved line');
});

test('a queued transcript edited on disk after a move never lets the moved line\'s time back into a voice', async (t) => {
  const { ws, queue, id, textSha } = await queued(t);
  const f = fakes();
  const store = new VoiceprintStore(() => path.join(ws, '.private-voices'));
  const service = new VoiceprintService(store, f.engine, f.models, queue, f.stakeholders, () => ws);
  const transcription = new MeetingTranscriptionService(queue, f.models, {} as TranscriptionEngine);
  await transcription.nameSpeakers(id, 'call.wav', { transcript_sha256: textSha, names: { 'Speaker 1': { name: 'Kim Park', ref: 'STK-0002' } } });
  await qMove(queue, transcription, id, 'call.wav', { transcript_sha256: textSha, part: line(2), to: 'Speaker 2' });
  await fsp.writeFile(path.join(await queue.meetingFolder(id), 'call.transcript.md'), TEXT.replace('said by someone else', 'edited by hand'));
  await assert.rejects(service.remember({ source: { kind: 'queue', meeting: id, file: 'call.wav', transcript_sha256: textSha }, label: 'Speaker 1', consent: true, consent_ref: 'STK-0002' }), /changed meanwhile/);
  assert.equal(f.calls.length, 0, 'the recording was never read');
});

test('a name an older version left for a new speaker never passes to the next new speaker, in all three places', async (t) => {
  // The queue: Speaker 3 named, its move lost.
  const q = await queued(t);
  const transcription = new MeetingTranscriptionService(q.queue, fakes().models, {} as TranscriptionEngine);
  await q.queue.withQueue(async () => {
    const meeting = await q.queue.loadMeeting(q.id);
    meeting.files.find((x) => x.name === 'call.wav')!.recording!.speaker_names = { transcript_sha256: q.textSha, names: [{ label: 'Speaker 3', name: 'Jo Lin', ref: 'STK-0003' }] };
    await q.queue.saveMeeting(meeting);
  });
  const queued3 = await qMove(q.queue, transcription, q.id, 'call.wav', { transcript_sha256: q.textSha, part: line(2), to: 'new' });
  assert.equal(queued3.to, 'Speaker 3');
  assert.equal(queued3.meeting.files.find((x) => x.name === 'call.wav')!.recording!.speaker_names, undefined, 'the new Speaker 3 is nobody');
});

test('reviewed: an older version\'s leftover name is never given to a new speaker; a speaker without lines is not listed nor reported', async (t) => {
  const { ws, id, textSha, list } = await reviewed(t, {
    moveInQueue: false,
    beforeDigest: async (_w, mid, queue, transcription, sha256) => {
      // Speaker 2 named, then its only line moved to Speaker 1; and a name an older version left for a lost Speaker 3.
      await transcription.nameSpeakers(mid, 'a.wav', { transcript_sha256: sha256, names: { 'Speaker 2': { name: 'Jo Lin', ref: 'STK-0003' } } });
      await qMove(queue, transcription, mid, 'a.wav', { transcript_sha256: sha256, part: line(1), to: 'Speaker 1' });
      await queue.withQueue(async () => {
        const meeting = await queue.loadMeeting(mid);
        const r = meeting.files.find((x) => x.name === 'a.wav')!.recording!;
        r.speaker_names = { transcript_sha256: sha256, names: [...r.speaker_names!.names, { label: 'Speaker 3', name: 'Guest', ref: 'STK-0003' }] };
        await queue.saveMeeting(meeting);
      });
    },
  });
  assert.doesNotMatch(list, /Speaker 2 = Jo Lin/, 'a speaker none of whose lines counts for them is not reported');
  assert.doesNotMatch(list, /Speaker 3 = Guest/, 'nor a name of a label the transcript does not have');
  const view = () => history.detail(id).then((d) => d.originals[0]!);
  assert.deepEqual((await view()).labels.map((l) => l.label), ['Speaker 1'], 'the page lists only speakers with a line');
  const back = await oMove(ws, id, { recording: 'a.wav', transcript_sha256: textSha, part: line(1), to: 'Speaker 2' });
  assert.equal(back.moved.left, false);
  assert.deepEqual((await view()).names.map((n) => [n.label, n.name]), [['Speaker 1', 'Kim Park'], ['Speaker 2', 'Jo Lin']], 'Undo brings Speaker 2 back with its name');

  // v1 and a version as an older version saved them: a Speaker 3 name without its move.
  await editManifest(ws, id, (m) => {
    const o = m.versions[0]!.originals![0]!;
    o.names = [...(o.names ?? []), { label: 'Speaker 3', name: 'Guest', ref: 'STK-0003' }];
    delete o.moves;
  });
  const fresh = await oMove(ws, id, { recording: 'a.wav', transcript_sha256: textSha, part: line(2), to: 'new' });
  assert.equal(fresh.moved.to, 'Speaker 3');
  assert.ok(!fresh.original.names?.some((n) => n.label === 'Speaker 3'), 'v1: the new Speaker 3 is nobody');

  const folder = await readFolder(ws, id);
  const ok = folder as Extract<typeof folder, { state: 'ok' }>;
  const name = 'v2.transcript.md';
  await fsp.mkdir(path.join(ok.dir, 'v2'));
  await fsp.writeFile(path.join(ok.dir, 'v2', name), TEXT);
  await editManifest(ws, id, (m) => {
    m.versions.push({ id: 'v2', at: new Date().toISOString(), made_from: 'transcription', files: [{ name, sha256: textSha }], model: 'fictional', language: 'en', from: { name: `${id}-a.wav`, sha256: 'c'.repeat(64) },
      speakers: { transcript: name, transcript_sha256: textSha, voices: [{ label: 'Speaker 1', intervals: [[0.2, 4.8]], seconds: 4.6 }, { label: 'Speaker 2', intervals: [], seconds: 0 }], names: [{ label: 'Speaker 3', name: 'Guest', ref: 'STK-0003' }] } } as FolderVersion);
  });
  const v = await vMove(ws, id, { version: 'v2', transcript_sha256: textSha }, { part: line(2), to: 'new' });
  assert.equal(v.moved.to, 'Speaker 3');
  assert.equal(v.version.speakers?.names, undefined, 'a version: the new Speaker 3 is nobody');
});

test('a stale Undo or a retried New speaker is refused instead of changing what another window did', async (t) => {
  const { queue, id, textSha } = await queued(t);
  const transcription = new MeetingTranscriptionService(queue, fakes().models, {} as TranscriptionEngine);
  const seen = movesRevision([]);
  const request = { transcript_sha256: textSha, part: line(2), to: 'new', moves_revision: seen };
  const made = await transcription.moveLine(id, 'call.wav', request);
  assert.equal(made.to, 'Speaker 3');
  await assert.rejects(transcription.moveLine(id, 'call.wav', request), /speakers of this transcript changed meanwhile/, 'a retry after a lost answer makes no Speaker 4');
  // Another window moves the line on; the first window's Undo, made on what it saw, is refused.
  await qMove(queue, transcription, id, 'call.wav', { transcript_sha256: textSha, part: line(2), to: 'Speaker 2' });
  await assert.rejects(transcription.moveLine(id, 'call.wav', { ...request, to: 'Speaker 1', moves_revision: movesRevision(made.meeting.files.find((x) => x.name === 'call.wav')!.recording!.speaker_moves!.moves) }), /changed meanwhile/);
  assert.deepEqual(movesFor((await queue.loadMeeting(id)).files.find((x) => x.name === 'call.wav')!.recording).map((m) => m.to), ['Speaker 2']);
  await assert.rejects(transcription.moveLine(id, 'call.wav', { transcript_sha256: textSha, part: line(2), to: 'Speaker 1' }), /Invalid moves_revision/);
});

test('a suggestion hidden because a moved line touched it cannot be used on a Transcribe again version', async (t) => {
  const { ws, id } = await reviewed(t, { moveInQueue: false });
  const folder = await readFolder(ws, id);
  const ok = folder as Extract<typeof folder, { state: 'ok' }>;
  const name = 'v2.transcript.md';
  const textSha = sha(TEXT);
  await fsp.mkdir(path.join(ok.dir, 'v2'));
  await fsp.writeFile(path.join(ok.dir, 'v2', name), TEXT);
  await editManifest(ws, id, (m) => {
    m.versions.push({ id: 'v2', at: new Date().toISOString(), made_from: 'transcription', files: [{ name, sha256: textSha }], model: 'fictional', language: 'en', from: ok.manifest.audio[0]!,
      speakers: { transcript: name, transcript_sha256: textSha, voices: [{ label: 'Speaker 1', intervals: [[0.2, 4.8], [10.2, 13.8]], seconds: 8.2 }, { label: 'Speaker 2', intervals: [[5.2, 8.8]], seconds: 3.6 }],
        suggestions: { model_sha256: VOICE_MODEL.sha256, items: [{ label: 'Speaker 1', ref: 'STK-0002', score: 0.9 }] } } } as FolderVersion);
  });
  await vMove(ws, id, { version: 'v2', transcript_sha256: textSha }, { part: line(2), to: 'Speaker 2' });
  assert.deepEqual((await history.detail(id)).versions.find((v) => v.id === 'v2')!.speakers!.suggestions, [], 'the page hides it');
  await assert.rejects(nameVersionSpeakers(ws, id, { version: 'v2', transcript_sha256: textSha }, { 'Speaker 1': { name: 'Kim Park', ref: 'STK-0002' } }, { label: 'Speaker 1', ref: 'STK-0002', model_sha256: VOICE_MODEL.sha256 }), /no longer there/);
  assert.equal((await readFolder(ws, id) as Extract<typeof folder, { state: 'ok' }>).manifest.versions.find((v) => v.id === 'v2')!.speakers!.names, undefined, 'nobody was named');
});

test('working out the effects of many moved lines parses the transcript once', () => {
  const clock = (n: number) => new Date(n * 1000).toISOString().slice(11, 19);
  const big = Array.from({ length: MAX_LINE_MOVES }, (_, i) => `#${i + 1} [${clock(i * 2)} → ${clock(i * 2 + 1)}] Speaker 1\n  Fictional ${i}.`).join('\n\n');
  const moves = writtenParts(big).map((p) => ({ index: p.index, start: p.start, text_hash: lineTextHash(p.text), from: 'Speaker 1', to: 'Speaker 2' }));
  const voices = [{ label: 'Speaker 1', intervals: [[0, 2000]] as [number, number][], seconds: 2000 }];
  const before = turnListStats.parses;
  moveEffects(voices, big, moves);
  assert.equal(turnListStats.parses - before, 1);
});

test('each persisted copy carries the moves into v1 on its own: the handoff alone, and the update\'s record alone', async (t) => {
  // Without the handoff: from the update's record.
  const a = await reviewed(t, { beforeDone: async (w, u) => { await fsp.rm(path.join(w, 'context-updates', u, '.meeting-speakers.json'), { force: true }); } });
  assert.deepEqual((await v1Of(a.ws, a.id)).originals![0]!.moves?.map((m) => m.to), ['Speaker 3']);
  // Without the record's moves: from the handoff.
  const b = await reviewed(t, {
    beforeDone: async (w, u) => {
      const file = path.join(w, 'context-updates', u, 'update.md');
      const parsed = parseMarkdown(await fsp.readFile(file, 'utf-8'));
      for (const m of (parsed.data as { digest_meetings: { recordings?: Record<string, unknown>[] }[] }).digest_meetings) for (const r of m.recordings ?? []) delete r['speaker_moves'];
      await fsp.writeFile(file, stringifyMarkdown(parsed.content, parsed.data));
    },
  });
  assert.deepEqual((await v1Of(b.ws, b.id)).originals![0]!.moves?.map((m) => m.to), ['Speaker 3']);
});

test('the routes move a line in the queue and on a reviewed meeting', async (t) => {
  const { ws, id, textSha } = await reviewed(t, { moveInQueue: false });
  const { registerRoutes } = await import('../src/routes');
  const { errorHandler } = await import('../src/middleware/errorHandler');
  const express = (await import('express')).default;
  const app = express();
  app.use(express.json());
  registerRoutes(app);
  app.use(errorHandler);
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())); });
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const put = (url: string, body: unknown) => fetch(base + url, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const res = await put(`/api/meetings/${id}/versions/v1/lines`, { recording: 'a.wav', transcript_sha256: textSha, part: line(2), to: 'Speaker 2', moves_revision: movesRevision([]) });
  assert.equal(res.status, 200, await res.clone().text());
  assert.deepEqual(((await res.json()) as { originals: { moves: { to: string }[] }[] }).originals[0]!.moves.map((m) => m.to), ['Speaker 2']);
  const stale = await put(`/api/meetings/${id}/versions/v1/lines`, { recording: 'a.wav', transcript_sha256: textSha, part: line(2), to: 'Speaker 2', moves_revision: movesRevision([]) });
  assert.equal(stale.status, 409);

  const queue = new MeetingDigestService();
  const m = await queue.createMeeting({ title: 'Fictional sync', meeting_date: '2026-11-04' });
  await queue.addFile(m.id, 'call.wav', silentWav(15));
  await queue.addFile(m.id, 'call.transcript.md', Buffer.from(TEXT));
  await queue.withQueue(async () => {
    const meeting = await queue.loadMeeting(m.id);
    meeting.files.find((x) => x.name === 'call.wav')!.recording = { status: 'done', transcript: 'call.transcript.md', transcript_sha256: textSha, seconds: 15 };
    await queue.saveMeeting(meeting);
  });
  const q = await put(`/api/meeting-queue/${m.id}/recordings/call.wav/lines`, { transcript_sha256: textSha, part: line(2), to: 'new', moves_revision: movesRevision([]) });
  assert.equal(q.status, 200, await q.clone().text());
  const files = ((await q.json()) as { files: { name: string; recording?: { speaker_moves?: { moves: { to: string }[] } } }[] }).files;
  assert.deepEqual(files.find((x) => x.name === 'call.wav')!.recording!.speaker_moves!.moves.map((x) => x.to), ['Speaker 3']);
  assert.ok(ws);
});

test('a digest checks names against the transcript even when no line was moved', async (t) => {
  const { list } = await reviewed(t, {
    moveInQueue: false,
    beforeDigest: async (_w, mid, queue, _transcription, sha256) => {
      // A name an older version left for a Speaker 3 whose move it lost: the transcript has no Speaker 3.
      await queue.withQueue(async () => {
        const meeting = await queue.loadMeeting(mid);
        const r = meeting.files.find((x) => x.name === 'a.wav')!.recording!;
        r.speaker_names = { transcript_sha256: sha256, names: [...r.speaker_names!.names, { label: 'Speaker 3', name: 'Guest', ref: 'STK-0003' }] };
        await queue.saveMeeting(meeting);
      });
    },
  });
  assert.match(list, /Speaker 1 = Kim Park/);
  assert.doesNotMatch(list, /Speaker 3 = Guest/);
});
