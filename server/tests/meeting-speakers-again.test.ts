import { test } from 'node:test';
// A background job that fails must be caught by the service, never left to crash the dashboard.
const unhandled: unknown[] = [];
process.on('unhandledRejection', (reason) => { unhandled.push(reason); });
import assert from 'node:assert/strict';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import { createHash } from 'node:crypto';
import { ContextUpdateService } from '../src/services/contextUpdateService';
import { MeetingHistoryService } from '../src/services/meetingHistoryService';
import { MeetingDigestService } from '../src/services/meetingDigestService';
import { audioTranscriptMarkdown, MeetingTranscriptionService } from '../src/services/meetingTranscription';
import { readFolder } from '../src/services/meetingFolder';
import { cancelTranscription, requestTranscription } from '../src/services/meetingVersions';
import { FOUND_AGAIN_LINE, partSpan, relabelTranscript, transcriptSource } from '../src/services/transcription/relabel';
import { stringifyMarkdown } from '../src/utils/markdown';
import type { SpeakerTurn } from '../src/services/transcription/parts';
import type { TranscriptionEngine } from '../src/services/transcription/engine';
import type { TranscriptionModelService } from '../src/services/transcriptionModels';

/**
 * Find speakers again (#481): only speaker detection on a reviewed meeting's kept recording; the transcript's words
 * stay, its lines get new labels, and the result is a new version the user chooses.
 */

async function workspace(t: { after: (fn: () => Promise<void> | void) => void }): Promise<string> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'gtd-speakers-again-'));
  const previous = process.env.ESB_WORKSPACE_PATH;
  process.env.ESB_WORKSPACE_PATH = dir;
  const models = process.env.ESB_MODELS_PATH;
  process.env.ESB_MODELS_PATH = path.join(dir, '.models');
  t.after(async () => {
    await MeetingTranscriptionService.settled();
    if (previous === undefined) delete process.env.ESB_WORKSPACE_PATH; else process.env.ESB_WORKSPACE_PATH = previous;
    if (models === undefined) delete process.env.ESB_MODELS_PATH; else process.env.ESB_MODELS_PATH = models;
    await fsp.rm(dir, { recursive: true, force: true });
  });
  for (const d of ['tasks/active', 'tasks/archive', 'context-updates', '.situation-board/routines', '.situation-board/trash']) await fsp.mkdir(path.join(dir, d), { recursive: true });
  return dir;
}

const updates = new ContextUpdateService();
const history = new MeetingHistoryService();
const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const WAV = 'RIFF fictional audio';
const AUDIO = 'MQ-2026-0003-call.wav';
const TRANSCRIPT = 'MQ-2026-0003-call.transcript.md';
const ID = 'MQ-2026-0003';
/** The transcript this app made from the recording, with one speaker heard everywhere and a last part unclear. */
const MADE = audioTranscriptMarkdown(AUDIO, sha(WAV), 'whisper-large-v3-turbo', 'auto', 15, [
  { start: 0.2, end: 4.4, text: 'Fictional opening words.', speaker: 1 },
  { start: 5.3, end: 9.6, text: 'Ask Dual Line for a quote.', speaker: 1 },
  { start: 10.1, end: 14.2, text: 'Sounds good, thank you.' },
], true);
/** A transcript that was not made from this recording here, such as a call's own transcript. */
const ELSEWHERE = '# Fictional recorded call\n\nSpeaker 1: Ask Dual Line for a quote.\n';
/** What a new detection hears: one voice to 5 s, another after. */
const TURNS: SpeakerTurn[] = [{ start: 0, end: 4.9, speaker: 1 }, { start: 5, end: 15, speaker: 2 }];

/** Every model installed, unless `missing` names one. */
const modelsWith = (missing?: string) => ({
  readSettings: async () => ({ model: 'whisper-large-v3-turbo', language: 'auto' }),
  installedPath: async (id: string) => (id === missing ? null : '/fictional/model'),
}) as unknown as TranscriptionModelService;

function speakerEngine(turns = TURNS): { engine: TranscriptionEngine; calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    engine: {
      findSpeakers: async (wav: string) => { calls.push(wav); return { turns, heard: [], seconds: 15 }; },
      transcribe: async () => { throw new Error('a full transcription must not run'); },
      transcribeWithSpeakers: async () => { throw new Error('a full transcription must not run'); },
    } as unknown as TranscriptionEngine,
  };
}

/** A recorded meeting reviewed with Keep recordings on: its recording and `transcript` in its own folder. */
async function reviewed(ws: string, transcript = MADE): Promise<void> {
  const id = 'CU-2026-0001';
  const dir = path.join(ws, 'context-updates', id);
  const files: Record<string, string> = { [AUDIO]: WAV, [TRANSCRIPT]: transcript, 'MQ-2026-0003-notes.md': 'Fictional notes' };
  await fsp.mkdir(path.join(dir, 'materials'), { recursive: true });
  for (const [name, content] of Object.entries(files)) await fsp.writeFile(path.join(dir, 'materials', name), content);
  await fsp.writeFile(path.join(dir, 'update.md'), stringifyMarkdown('', {
    schema_version: '1.0', id, type: 'context-update', title: 'Fictional digest', status: 'in_review', source_date: '2026-10-27',
    created_at: '2026-10-27T18:00:00.000Z', updated_at: '2026-10-28T09:00:00.000Z', origin: 'meetings', kind: 'daily-digest', keep_recordings: true,
    materials: Object.keys(files).map((name) => ({ name, size: 1, type: 'text/plain' })),
    digest_meetings: [{
      id: ID, title: 'Recorded call', meeting_date: '2026-10-27',
      files: [{ source: 'call.wav', file: AUDIO, sha256: sha(WAV) }, { source: 'notes.md', file: 'MQ-2026-0003-notes.md', sha256: sha('Fictional notes') }],
      recordings: [{ source: 'call.wav', source_sha256: sha(WAV), transcript: TRANSCRIPT, transcript_sha256: sha(transcript), complete: true, file: AUDIO }],
    }],
    transcripts: [{ file: TRANSCRIPT, source: AUDIO, source_sha256: sha(WAV), sha256: sha(transcript), complete: true, kind: 'audio' }],
    meeting_records: [{ id: 'M-01', title: 'Recorded call', meeting_date: '2026-10-27', meeting: ID, source: TRANSCRIPT, attendees: [{ name: 'Jane Doe' }], decisions: [] }],
  }));
  await updates.close(id);
}

const ask = (ws: string) => requestTranscription(ws, ID, { file: AUDIO, transcript: TRANSCRIPT, model: 'speaker-detection', language: 'auto', speakers: true, only: 'speakers' });
const manifest = async (ws: string) => { const f = await readFolder(ws, ID); assert.equal(f.state, 'ok'); return (f as Extract<typeof f, { state: 'ok' }>).manifest; };
/** The lines of what was said, and the part lines without their labels: what must never change. */
const words = (markdown: string) => markdown.split('\n').filter((l) => /^ {2}\S/.test(l) || /^#\d+ \[/.test(l)).map((l) => l.replace(/ Speaker \d+$/, ''));

test('relabelling keeps every line of what was said and puts labels from the new turns', () => {
  assert.equal(transcriptSource(MADE), sha(WAV), 'made from this recording here');
  assert.equal(transcriptSource(ELSEWHERE), null);
  const out = relabelTranscript(MADE, TURNS)!;
  assert.deepEqual(words(out.markdown), words(MADE), 'the words are untouched');
  assert.deepEqual(out.markdown.split('\n').filter((l) => /^#\d+ \[/.test(l)), ['#1 [00:00:00 → 00:00:04] Speaker 1', '#2 [00:00:05 → 00:00:09] Speaker 2', '#3 [00:00:10 → 00:00:14] Speaker 2']);
  assert.deepEqual(out.labels, [[1, 1], [2, 2]]);
  assert.match(out.markdown, /^- 2 voices told apart\./m);
  assert.equal(out.markdown.split('\n').filter((l) => l === FOUND_AGAIN_LINE).length, 1);
  // Numbered as the transcript meets them, and the note is added once however often it is done.
  const swapped = relabelTranscript(out.markdown, TURNS.map((x) => ({ ...x, speaker: 3 - x.speaker })))!;
  assert.deepEqual(swapped.labels, [[2, 1], [1, 2]]);
  assert.equal(swapped.markdown.split('\n').filter((l) => l === FOUND_AGAIN_LINE).length, 1);
  // A part across a change of voice stays unlabelled: a guess must not become a name.
  const mixed = relabelTranscript(MADE, [{ start: 0, end: 7, speaker: 1 }, { start: 7, end: 15, speaker: 2 }])!;
  assert.match(mixed.markdown, /^#2 \[00:00:05 → 00:00:09\]$/m);
  assert.deepEqual(partSpan(3, 3), { start: 3, end: 4 }, 'a part within one second covers it');
  assert.equal(relabelTranscript(ELSEWHERE, TURNS), null, 'no parts');
});

test('Find speakers again adds a version with the same words and new labels, chosen like any other', async (t) => {
  const ws = await workspace(t);
  await reviewed(ws);
  assert.equal((await history.detail(ID)).sources.find((s) => s.file === AUDIO)?.speakers_again, true, 'offered');
  await ask(ws);
  const asked = (await history.detail(ID)).transcription!;
  assert.equal(asked.only_speakers, true);
  assert.ok(asked.request_id);
  const run = speakerEngine();
  await new MeetingTranscriptionService(new MeetingDigestService(), modelsWith(), run.engine).tick();
  await MeetingTranscriptionService.settled();
  assert.match(run.calls[0]!, /meetings[/\\]MQ-2026-0003[/\\]audio[/\\]MQ-2026-0003-call\.wav$/);

  const m = await manifest(ws);
  assert.equal(m.transcribe, undefined, 'done');
  assert.equal(m.current, 'v1', 'nothing switches by itself');
  const v2 = m.versions[1]!;
  assert.deepEqual([v2.id, v2.made_from, v2.only_speakers, v2.base, v2.model], ['v2', 'transcription', true, 'v1', 'speaker-detection']);
  assert.deepEqual(v2.speakers?.voices.map((v) => v.label), ['Speaker 1', 'Speaker 2']);
  assert.equal(v2.speakers?.names, undefined, 'names start unnamed: they are per transcript');
  const text = await fsp.readFile(path.join(ws, 'meetings', ID, 'v2', TRANSCRIPT), 'utf-8');
  assert.deepEqual(words(text), words(MADE), 'the words are those of the reviewed transcript');
  assert.match(text, /^#2 \[00:00:05 → 00:00:09\] Speaker 2$/m);
  assert.equal(await fsp.readFile(path.join(ws, 'meetings', ID, 'v2', 'MQ-2026-0003-notes.md'), 'utf-8'), 'Fictional notes', 'the other files carried over');

  const detail = await history.detail(ID);
  assert.deepEqual(detail.versions.map((v) => [v.id, v.only_speakers, v.current]), [['v1', false, true], ['v2', true, false]]);
  await history.chooseVersion(ID, 'v2');
  assert.match(await history.text(ID, AUDIO), /\] Speaker 2\n {2}Sounds good, thank you\./);
  assert.deepEqual(unhandled, []);
});

test('Stop and Dismiss name the request the page showed: a stale one stops nothing', async (t) => {
  const ws = await workspace(t);
  await reviewed(ws);
  await ask(ws);
  const first = (await history.detail(ID)).transcription!.request_id!;
  await cancelTranscription(ws, ID, first);
  await ask(ws);
  const service = new MeetingTranscriptionService(new MeetingDigestService(), modelsWith(), speakerEngine().engine);
  await assert.rejects(service.stopFolder(ID, first), (err: { statusCode?: number }) => err.statusCode === 409, 'the page saw the first request');
  const now = (await manifest(ws)).transcribe;
  assert.equal(now?.status, 'pending', 'the newer request still waits');
  await service.stopFolder(ID, now!.request_id);
  assert.equal((await manifest(ws)).transcribe, undefined);
});

test('not offered without the kept recording, nor for a transcript made elsewhere', async (t) => {
  const ws = await workspace(t);
  await reviewed(ws, ELSEWHERE);
  assert.equal((await history.detail(ID)).sources.find((s) => s.file === AUDIO)?.speakers_again, false);
  await assert.rejects(ask(ws), (err: { statusCode?: number; message: string }) => err.statusCode === 409 && /not made from this recording/.test(err.message));

  const kept = await workspace(t);
  await reviewed(kept);
  await fsp.rm(path.join(kept, 'meetings', ID, 'audio', AUDIO));
  const source = (await history.detail(ID)).sources.find((s) => s.file === AUDIO);
  assert.equal(source?.speakers_again, false, 'no recording kept');
  await assert.rejects(ask(kept), (err: { statusCode?: number }) => err.statusCode === 410);
});

test('without the speaker model it says so, when asked and when it was removed before it ran', async (t) => {
  const ws = await workspace(t);
  await reviewed(ws);
  // Settings > Transcription has no speaker model in this workspace.
  await assert.rejects(history.transcribeAgain(ID, { file: AUDIO, only: 'speakers' }),
    (err: { statusCode?: number; message: string }) => err.statusCode === 409 && /speaker model is not downloaded/.test(err.message));
  assert.equal((await manifest(ws)).transcribe, undefined, 'nothing asked');

  await ask(ws);
  const run = speakerEngine();
  await new MeetingTranscriptionService(new MeetingDigestService(), modelsWith('speaker-detection'), run.engine).tick();
  await MeetingTranscriptionService.settled();
  const m = await manifest(ws);
  assert.equal(m.transcribe?.status, 'failed');
  assert.match(m.transcribe!.error!, /speaker model is not downloaded/);
  assert.equal(run.calls.length, 0, 'nothing ran');
  assert.equal(m.versions.length, 1);
});
