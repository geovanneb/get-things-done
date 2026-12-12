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
import { readFolder, SPEAKER_MODEL_ID, writeManifest, type FolderManifest } from '../src/services/meetingFolder';
import { CATALOG, runnableModel, SPEAKER_MODEL, TranscriptionModelService as Models } from '../src/services/transcriptionModels';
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

const ask = (ws: string) => requestTranscription(ws, ID, { file: AUDIO, transcript: TRANSCRIPT, model: 'whisper-large-v3-turbo', language: 'auto', speakers: true, only: 'speakers' });
const manifest = async (ws: string) => { const f = await readFolder(ws, ID); assert.equal(f.state, 'ok'); return (f as Extract<typeof f, { state: 'ok' }>).manifest; };
/** The lines of what was said, and the part lines without their labels: what must never change. */
const words = (markdown: string) => markdown.split('\n').filter((l) => /^ {2}\S/.test(l) || /^#\d+ \[/.test(l)).map((l) => l.replace(/ Speaker \d+$/, ''));

test('relabelling keeps every line of what was said and puts labels from the new turns', () => {
  assert.equal(transcriptSource(MADE), sha(WAV), 'made from this recording here');
  assert.equal(transcriptSource(ELSEWHERE), null);
  assert.equal(SPEAKER_MODEL_ID, SPEAKER_MODEL.id, 'the folder knows the speaker model by the same id');
  // Whole seconds: a part [4 → 5] really lies about 4.5 to 5.5, so a voice changing at 4.7 s is the later one.
  const short = audioTranscriptMarkdown(AUDIO, sha(WAV), 'whisper-large-v3-turbo', 'auto', 10, [{ start: 4.2, end: 5.3, text: 'Yes.' }], true);
  const later = relabelTranscript(short, [{ start: 0, end: 4.7, speaker: 1 }, { start: 4.7, end: 10, speaker: 2 }])!;
  assert.deepEqual(later.labels, [[2, 1]]);
  assert.match(later.markdown, /^#1 \[00:00:04 → 00:00:05\] Speaker 1$/m);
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
  assert.equal(asked.model, 'whisper-large-v3-turbo', 'the request names a transcription model, for an older dashboard');
  assert.equal(asked.only_speakers, true);
  assert.ok(asked.request);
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
  const first = (await history.detail(ID)).transcription!.request;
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
  await assert.rejects(ask(ws), (err: { statusCode?: number; message: string }) => err.statusCode === 409 && /not made on this computer from a recording/.test(err.message));

  // Each refusal says what is wrong with the transcript shown.
  const other = await workspace(t);
  await reviewed(other, audioTranscriptMarkdown(AUDIO, sha('another recording'), 'whisper-large-v3-turbo', 'auto', 15, [{ start: 0, end: 2, text: 'Words.' }], true));
  await assert.rejects(ask(other), (err: { statusCode?: number; message: string }) => err.statusCode === 409 && /made from another recording/.test(err.message));
  const empty = await workspace(t);
  await reviewed(empty, audioTranscriptMarkdown(AUDIO, sha(WAV), 'whisper-large-v3-turbo', 'auto', 15, [], true));
  await assert.rejects(ask(empty), (err: { statusCode?: number; message: string }) => err.statusCode === 409 && /no timed parts/.test(err.message));
  const long = await workspace(t);
  await reviewed(long, audioTranscriptMarkdown(AUDIO, sha(WAV), 'whisper-large-v3-turbo', 'auto', 5 * 3600, [{ start: 0, end: 2, text: 'Words.' }], true));
  const longSource = (await history.detail(ID)).sources.find((s) => s.file === AUDIO);
  assert.deepEqual([longSource?.speakers_again, longSource?.speakers_again_blocked], [true, 'too_long'], 'shown, but not possible');
  await assert.rejects(ask(long), (err: { statusCode?: number; message: string }) => err.statusCode === 409 && /too long for speaker detection/.test(err.message));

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

/** Adds a version to the meeting by hand, as another change would, with `files` (name → content), and makes it current. */
async function addVersion(ws: string, version: Partial<FolderManifest['versions'][number]>, files: Record<string, string>): Promise<void> {
  const f = await readFolder(ws, ID);
  assert.equal(f.state, 'ok');
  const folder = f as Extract<typeof f, { state: 'ok' }>;
  const id = `v${folder.manifest.versions.length + 1}`;
  await fsp.mkdir(path.join(folder.dir, id));
  for (const [name, content] of Object.entries(files)) await fsp.writeFile(path.join(folder.dir, id, name), content);
  const listed = Object.entries(files).map(([name, content]) => ({ name, sha256: sha(content) }));
  await writeManifest(folder, { ...folder.manifest, current: id, versions: [...folder.manifest.versions, { id, at: '2026-11-01T00:00:00.000Z', made_from: 'correction', correction: 'CU-2026-0002', base: 'v1', files: listed, ...version } as FolderManifest['versions'][number]] });
}

const tick = async (ws: string, engine: TranscriptionEngine, models = modelsWith()) => {
  await new MeetingTranscriptionService(new MeetingDigestService(), models, engine).tick();
  await MeetingTranscriptionService.settled();
  return manifest(ws);
};

test('the new version is made from the version asked on, also when another one became current meanwhile', async (t) => {
  const ws = await workspace(t);
  await reviewed(ws);
  await ask(ws);
  await addVersion(ws, {}, { [TRANSCRIPT]: MADE, 'MQ-2026-0003-notes.md': 'Corrected fictional notes' });
  const m = await tick(ws, speakerEngine().engine);
  assert.equal(m.transcribe, undefined);
  const v3 = m.versions[2]!;
  assert.deepEqual([v3.id, v3.only_speakers, v3.base], ['v3', true, 'v1']);
  assert.equal(await fsp.readFile(path.join(ws, 'meetings', ID, 'v3', 'MQ-2026-0003-notes.md'), 'utf-8'), 'Fictional notes', 'v1\'s notes, not the current version\'s');
  assert.equal(m.current, 'v2', 'the current one stays');
});

test('a file of the base that changed on disk fails the request once, with the reason; it is not run again', async (t) => {
  const ws = await workspace(t);
  await reviewed(ws);
  await ask(ws);
  await fsp.writeFile(path.join(ws, 'meetings', ID, 'v1', 'MQ-2026-0003-notes.md'), 'Edited on disk');
  const run = speakerEngine();
  const m = await tick(ws, run.engine);
  assert.equal(m.transcribe?.status, 'failed');
  assert.match(m.transcribe!.error!, /MQ-2026-0003-notes\.md of v1 changed or went missing/);
  await tick(ws, run.engine);
  assert.equal(run.calls.length, 1, 'never run again by itself');
  assert.equal((await manifest(ws)).versions.length, 1);
});

test('no voice clear enough fails with that reason and adds no version', async (t) => {
  const ws = await workspace(t);
  await reviewed(ws);
  await ask(ws);
  // Two voices taking turns every half second: no line has one clear voice.
  const mixed: SpeakerTurn[] = Array.from({ length: 30 }, (_, i) => ({ start: i / 2, end: i / 2 + 0.5, speaker: (i % 2) + 1 }));
  const m = await tick(ws, speakerEngine(mixed).engine);
  assert.equal(m.transcribe?.status, 'failed');
  assert.match(m.transcribe!.error!, /No voice was clear enough/);
  assert.equal(m.versions.length, 1);
});

test('the version keeps the language of the transcript it relabelled', async (t) => {
  const ws = await workspace(t);
  await reviewed(ws);
  await addVersion(ws, { made_from: 'transcription', model: 'whisper-large-v3-turbo', language: 'de', from: { name: AUDIO, sha256: sha(WAV) }, correction: undefined, base: undefined } as never,
    { [TRANSCRIPT]: MADE, 'MQ-2026-0003-notes.md': 'Fictional notes' });
  await ask(ws);
  const m = await tick(ws, speakerEngine().engine);
  assert.deepEqual([m.versions[2]?.base, m.versions[2]?.language], ['v2', 'de']);
});

test('older dashboards: a request without its mark is transcribed again in full; one naming the speaker model still finds speakers', async (t) => {
  const ws = await workspace(t);
  await reviewed(ws);
  // What this dashboard asks for: a real transcription model, from Settings.
  const installed = Models.prototype.installedPath;
  Models.prototype.installedPath = async () => '/fictional/model';
  t.after(() => { Models.prototype.installedPath = installed; });
  await history.transcribeAgain(ID, { file: AUDIO, only: 'speakers' });
  const request = (await manifest(ws)).transcribe!;
  assert.equal(request.model, await runnableModel((await new Models().readSettings()).model));
  assert.ok(CATALOG.find((c) => c.id === request.model)?.engine, 'a model a full transcription can run with');

  // An older dashboard rewrote meeting.json and dropped `only` and `base`: this one then transcribes again in full.
  const dir = path.join(ws, 'meetings', ID);
  const raw = JSON.parse(await fsp.readFile(path.join(dir, 'meeting.json'), 'utf-8')) as { transcribe: Record<string, unknown> };
  delete raw.transcribe['only']; delete raw.transcribe['base'];
  await fsp.writeFile(path.join(dir, 'meeting.json'), JSON.stringify(raw));
  const full: string[] = [];
  const engine = {
    findSpeakers: async () => { throw new Error('only speakers must not run'); },
    transcribeWithSpeakers: async (_wav: string, o: { model?: string; onSegment?: (x: unknown) => void }) => {
      full.push(o.model ?? '');
      const segments = [{ start: 0, end: 1, text: 'Fictional words.' }];
      for (const x of segments) o.onSegment?.(x);
      return { segments, seconds: 1, load_ms: 1, speaker_note: null, voices: [] };
    },
  } as unknown as TranscriptionEngine;
  let m = await tick(ws, engine);
  assert.deepEqual(full, [request.model]);
  assert.deepEqual([m.versions[1]?.made_from, m.versions[1]?.only_speakers], ['transcription', undefined]);

  // A request saved before it named a transcription model, and rewritten without its mark: still speakers only.
  await requestTranscription(ws, ID, { file: AUDIO, transcript: TRANSCRIPT, model: SPEAKER_MODEL.id, language: 'auto', speakers: true });
  m = await tick(ws, speakerEngine().engine);
  assert.deepEqual([m.versions[2]?.only_speakers, m.versions[2]?.base], [true, 'v1'], 'the version shown when it was claimed');

  // A version an older dashboard saved without its mark is still told apart by its model.
  const saved = JSON.parse(await fsp.readFile(path.join(dir, 'meeting.json'), 'utf-8')) as { versions: Record<string, unknown>[] };
  delete saved.versions[2]!['only_speakers']; delete saved.versions[2]!['base'];
  await fsp.writeFile(path.join(dir, 'meeting.json'), JSON.stringify(saved));
  assert.equal((await history.detail(ID)).versions[2]?.only_speakers, true);
});

test('the meeting is checked before the speaker model: a recording it does not have is 404 whatever is downloaded', async (t) => {
  const ws = await workspace(t);
  await reviewed(ws);
  await assert.rejects(history.transcribeAgain(ID, { file: 'MQ-2026-0003-other.wav', only: 'speakers' }), (err: { statusCode?: number }) => err.statusCode === 404);
  await assert.rejects(history.transcribeAgain('MQ-2026-0099', { file: AUDIO, only: 'speakers' }), (err: { statusCode?: number }) => err.statusCode === 404);
  const detail = await history.detail(ID);
  assert.equal(detail.sources.find((s) => s.file === AUDIO)?.speakers_again_blocked, 'speaker_model', 'shown with the reason it cannot run yet');
});

/** Rewrites meeting.json as an older dashboard does: the request without `only` and `base`, everything else kept. */
async function olderWrite(ws: string, change: (raw: { transcribe: Record<string, unknown>; current: string }) => void = () => {}): Promise<void> {
  const file = path.join(ws, 'meetings', ID, 'meeting.json');
  const raw = JSON.parse(await fsp.readFile(file, 'utf-8')) as { transcribe: Record<string, unknown>; current: string };
  delete raw.transcribe['only']; delete raw.transcribe['base'];
  change(raw);
  await fsp.writeFile(file, JSON.stringify(raw));
}

/** Words of another transcript of the same recording, as a correction would leave them. */
const CORRECTED = MADE.replace('Ask Dual Line for a quote.', 'Ask Dual Lane for a quote.');

test('an older dashboard rewriting the request while the job runs never mixes two versions in the result', async (t) => {
  const ws = await workspace(t);
  await reviewed(ws);
  await ask(ws);
  let started!: () => void;
  const running = new Promise<void>((resolve) => { started = resolve; });
  let go!: () => void;
  const gate = new Promise<void>((resolve) => { go = resolve; });
  const engine = {
    findSpeakers: async () => { started(); await gate; return { turns: TURNS, heard: [], seconds: 15 }; },
  } as unknown as TranscriptionEngine;
  const service = new MeetingTranscriptionService(new MeetingDigestService(), modelsWith(), engine);
  await service.tick();
  await running;
  // Meanwhile: another version is chosen, with other words and notes, by a dashboard that drops the request's mark.
  await addVersion(ws, {}, { [TRANSCRIPT]: CORRECTED, 'MQ-2026-0003-notes.md': 'Corrected fictional notes' });
  await olderWrite(ws);
  go();
  await MeetingTranscriptionService.settled();
  const m = await manifest(ws);
  const v3 = m.versions[2]!;
  assert.deepEqual([v3.id, v3.only_speakers, v3.base], ['v3', true, 'v1']);
  const dir = path.join(ws, 'meetings', ID, 'v3');
  assert.equal(await fsp.readFile(path.join(dir, 'MQ-2026-0003-notes.md'), 'utf-8'), 'Fictional notes', 'v1\'s notes');
  assert.match(await fsp.readFile(path.join(dir, TRANSCRIPT), 'utf-8'), /Ask Dual Line/, 'v1\'s words');
});

test('a file of the base that is gone fails the request once; it is not run again', async (t) => {
  const ws = await workspace(t);
  await reviewed(ws);
  await ask(ws);
  await fsp.rm(path.join(ws, 'meetings', ID, 'v1', 'MQ-2026-0003-notes.md'));
  const run = speakerEngine();
  const m = await tick(ws, run.engine);
  assert.deepEqual([m.transcribe?.status, m.transcribe?.reason], ['failed', 'changed']);
  await tick(ws, run.engine);
  assert.equal(run.calls.length, 1, 'never run again by itself');
  assert.equal((await manifest(ws)).versions.length, 1);
});

test('a request rewritten between listing and claiming is prepared again as it is now: never the speaker model for a transcription', async (t) => {
  const ws = await workspace(t);
  await reviewed(ws);
  await ask(ws);
  let rewritten = false;
  const models = {
    readSettings: async () => ({ model: 'whisper-large-v3-turbo', language: 'auto' }),
    installedPath: async (id: string) => {
      // The claim's model check for speakers only: an older dashboard rewrites the request right then.
      if (id === SPEAKER_MODEL.id && !rewritten) { rewritten = true; await olderWrite(ws); }
      return '/fictional/model';
    },
  } as unknown as TranscriptionModelService;
  const used: string[] = [];
  const engine = {
    findSpeakers: async () => { throw new Error('the request is no longer speakers only'); },
    transcribeWithSpeakers: async (_wav: string, o: { model?: string; onSegment?: (x: unknown) => void }) => {
      used.push(o.model ?? '');
      o.onSegment?.({ start: 0, end: 1, text: 'Fictional words.' });
      return { segments: [{ start: 0, end: 1, text: 'Fictional words.' }], seconds: 1, load_ms: 1, speaker_note: null, voices: [] };
    },
  } as unknown as TranscriptionEngine;
  let m = await tick(ws, engine, models);
  assert.equal(m.transcribe?.status, 'pending', 'left waiting, not claimed as what it was');
  m = await tick(ws, engine, models);
  assert.deepEqual(used, ['whisper-large-v3-turbo']);
  assert.equal(m.versions[1]?.only_speakers, undefined, 'transcribed again in full');
});

test('the version the page showed must still be current when Find speakers again is asked for', async (t) => {
  const ws = await workspace(t);
  await reviewed(ws);
  const installed = Models.prototype.installedPath;
  Models.prototype.installedPath = async () => '/fictional/model';
  t.after(() => { Models.prototype.installedPath = installed; });
  await addVersion(ws, {}, { [TRANSCRIPT]: CORRECTED, 'MQ-2026-0003-notes.md': 'Fictional notes' });
  // The page showed v1; another window chose v2 before the click.
  await assert.rejects(history.transcribeAgain(ID, { file: AUDIO, only: 'speakers', version: 'v1' }),
    (err: { statusCode?: number; message: string }) => err.statusCode === 409 && /changed meanwhile/.test(err.message));
  assert.equal((await manifest(ws)).transcribe, undefined, 'nothing asked');
  await assert.rejects(history.transcribeAgain(ID, { file: AUDIO, only: 'speakers', version: '../v1' }), (err: { statusCode?: number }) => err.statusCode === 400);
  await history.transcribeAgain(ID, { file: AUDIO, only: 'speakers', version: 'v2' });
  assert.equal((await manifest(ws)).transcribe?.base, 'v2');
});

test('a recovered request whose base was made from another recording is refused before speaker detection', async (t) => {
  const ws = await workspace(t);
  await reviewed(ws);
  await addVersion(ws, {}, { [TRANSCRIPT]: audioTranscriptMarkdown(AUDIO, sha('another recording'), 'whisper-large-v3-turbo', 'auto', 15, [{ start: 0, end: 2, text: 'Other words.' }], true), 'MQ-2026-0003-notes.md': 'Fictional notes' });
  // Saved before requests named a transcription model, and rewritten without its mark: its base is chosen at claim.
  await requestTranscription(ws, ID, { file: AUDIO, transcript: TRANSCRIPT, model: SPEAKER_MODEL.id, language: 'auto', speakers: true });
  const run = speakerEngine();
  const m = await tick(ws, run.engine);
  assert.deepEqual([m.transcribe?.status, m.transcribe?.reason], ['failed', 'not_this_recording']);
  assert.equal(run.calls.length, 0, 'no speaker detection ran');
  assert.equal(m.versions.length, 2);
});

test('an engine failure is saved as a reason and plain words: its own message, with local paths, stays out of the meeting', async (t) => {
  const ws = await workspace(t);
  await reviewed(ws);
  await ask(ws);
  const engine = { findSpeakers: async () => { throw new Error('The transcription engine stopped unexpectedly (exit code 1). /Users/fictional-person/models/segmentation.onnx'); } } as unknown as TranscriptionEngine;
  const m = await tick(ws, engine);
  assert.deepEqual([m.transcribe?.status, m.transcribe?.reason], ['failed', 'failed']);
  assert.doesNotMatch(await fsp.readFile(path.join(ws, 'meetings', ID, 'meeting.json'), 'utf-8'), /fictional-person/);
  const detail = (await history.detail(ID)).transcription!;
  assert.deepEqual([detail.reason, detail.error], ['failed', 'Speaker detection failed. Try again.']);
});

test('HTTP: Stop names one request or none; anything else is refused and the request is left as it is', async (t) => {
  const ws = await workspace(t);
  await reviewed(ws);
  const express = (await import('express')).default;
  const { registerRoutes } = await import('../src/routes');
  const { errorHandler } = await import('../src/middleware/errorHandler');
  const app = express();
  app.use(express.json());
  registerRoutes(app);
  app.use(errorHandler);
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())); });
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/meetings/${ID}/transcriptions`;
  const stop = (query = '') => fetch(`${base}${query}`, { method: 'DELETE' }).then((r) => r.status);
  const post = (body: unknown) => fetch(base, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then((r) => r.status);

  await ask(ws);
  const first = (await manifest(ws)).transcribe!.request_id!;
  assert.equal(await stop(`?request=${first}`), 204, 'the request the page showed');
  await ask(ws);
  const now = (await manifest(ws)).transcribe!.request_id!;
  assert.equal(await stop('?request='), 400, 'empty');
  assert.equal(await stop(`?request=${first}&request=${now}`), 400, 'repeated');
  assert.equal(await stop(`?request=${first}`), 409, 'stale');
  assert.equal((await manifest(ws)).transcribe?.request_id, now, 'the newer request is still there');
  assert.equal(await stop(), 204, 'none named: whatever is there (older pages)');
  assert.equal((await manifest(ws)).transcribe, undefined);

  assert.equal(await post({ file: AUDIO, only: 'everything' }), 400);
  assert.equal(await post({ file: AUDIO, only: 'speakers', version: 7 }), 400);
});
