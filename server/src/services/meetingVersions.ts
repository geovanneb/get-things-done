import * as path from 'path';
import { promises as fsp } from 'fs';
import { createHash, randomUUID } from 'crypto';
import { meetingsRoot, place, readFolder, withRecordFill, writeManifest, type FolderManifest, type FolderState, type FolderVersion, type OriginalSpeakers, type TranscribeRequest, type VersionSpeakers, type SpeakersFailure } from './meetingFolder';
import { confirmedNames, fillNames, labelsWithMoves, MAX_SPEAKER_NAMES, moveEffects, namesAfterMove, parseLineMoveRequest, parseSpeakerNames, SPEAKER_LABEL, withLineMove, type ConfirmedSpeakers, type LineMove, type LineMoveRequest, type SpeakerName, type SpeakerSuggestion } from './speakerData';
import { isMeetingId } from './meetingLibrary';
import { hashFile } from '../utils/fileHash';
import { fileInside, workspaceEntry } from '../utils/files';
import { lock, unlock } from '../utils/fileLock';
import { processAlive } from './runState';
import { applyChanges } from './transcriptChanges';
import { decodeText } from '../utils/transcript';
import { MAX_SPEAKER_SECONDS, transcriptParts, transcriptSeconds, transcriptSource } from './transcription/relabel';

/**
 * The versions of a meeting's text in its folder, and Transcribe again: everything that changes meeting.json after
 * the folder was made goes through here, one change at a time per meeting, across dashboards
 * (`meetings/.<id>.lock`).
 *
 * The rules, the same as for record corrections:
 * - a version counts only once it is written whole and listed in meeting.json (a folder `v3/` it does not list is a
 *   leftover of a crash, removed by recovery);
 * - nothing switches the current version by itself: a new transcription is added, and the user chooses it;
 * - an older version stays as it was, so what was made from it (a task's pinned sources, a correction) still holds.
 */

type Folder = Extract<FolderState, { state: 'ok' }>;
const LOCK_WAIT_MS = 5000;
const STALE_DRAFT_MS = 10 * 60 * 1000;

function httpError(status: number, message: string): Error {
  return Object.assign(new Error(message), { statusCode: status });
}

/** One change to a meeting's folder at a time, in this process and across dashboards. */
const chains = new Map<string, Promise<unknown>>();
async function withFolder<T>(ws: string, id: string, fn: (folder: Folder) => Promise<T>): Promise<T> {
  if (!isMeetingId(id)) throw httpError(400, 'Invalid meeting id');
  const key = path.join(meetingsRoot(ws), id);
  const before = chains.get(key) ?? Promise.resolve();
  const run = before.catch(() => {}).then(async () => {
    const root = await workspaceEntry(ws, meetingsRoot(ws));
    const held = await lock(path.join(root, `.${id}.lock`), LOCK_WAIT_MS, () => httpError(409, 'This meeting is being changed in another window; try again'));
    try {
      const folder = await readFolder(ws, id);
      if (folder.state === 'none') throw httpError(404, 'This meeting has no folder of its own: only meetings reviewed with their text kept have one');
      if (folder.state === 'damaged') throw httpError(409, `This meeting's folder cannot be used: ${folder.reason}`);
      return await fn(folder);
    } finally {
      await unlock(held);
    }
  });
  chains.set(key, run);
  try { return await run; } finally { if (chains.get(key) === run) chains.delete(key); }
}

/** Runs `fn` under the meeting folder's lock, with nothing else of the folder changing meanwhile (voice sample cleanup). */
export function withFolderLock<T>(ws: string, id: string, fn: () => Promise<T>): Promise<T> {
  return withFolder(ws, id, () => fn());
}

/** A request's identity: its id, or for one asked before requests had ids, when it was asked and for what. */
export const requestIdentity = (t: TranscribeRequest) => t.request_id ?? `${t.requested_at}|${t.file}|${t.transcript}`;

/**
 * The transcriptions this process runs now, from the moment one is claimed until its job ends: recovery under a
 * meeting's lock reads it, so a job started while another recovery was scanning is never taken for an orphan.
 */
const runningHere = new Set<string>();

/** The job of `generation` has ended in this process: from now on, a running request of it left on disk is an orphan. */
export function endTranscriptionJob(generation: string): void {
  runningHere.delete(generation);
}

const nextVersionId = (m: FolderManifest) => `v${Math.max(...m.versions.map((v) => Number(v.id.slice(1)))) + 1}`;

/** Asks for one recording of the meeting to be transcribed again. Refused while another one waits or runs. */
export async function requestTranscription(ws: string, id: string, input: Omit<TranscribeRequest, 'status' | 'requested_at'>, expectedVersion?: string): Promise<FolderManifest> {
  return withFolder(ws, id, async (folder) => {
    const m = folder.manifest;
    // The version the page showed when the user confirmed: another window may have chosen another one since.
    if (expectedVersion !== undefined && expectedVersion !== m.current) throw httpError(409, 'The transcript shown changed meanwhile; look again');
    const t = m.transcribe;
    if (t && t.status !== 'failed') throw httpError(409, 'A transcription of this meeting already waits or runs: stop it first');
    const audio = m.audio.find((a) => a.name === input.file);
    if (!audio) throw httpError(404, 'No such recording kept in this meeting');
    const full = await fileInside(folder.audioDir, audio.name).catch(() => null);
    if (!full) throw httpError(410, 'This recording is no longer kept');
    // Find speakers again relabels the transcript shown now: it must be one made from this very recording.
    const { base: _base, ...asked } = input;
    if (asked.only === 'speakers') {
      const { problem } = await speakersAgainCheck(folder, audio, asked.transcript);
      if (problem) throw httpError(409, problem);
    }
    const next: FolderManifest = { ...m, transcribe: { ...asked, ...(asked.only === 'speakers' ? { base: m.current } : {}), status: 'pending', requested_at: new Date().toISOString(), request_id: randomUUID() } };
    await writeManifest(folder, next);
    return next;
  });
}

/**
 * Why the words of `text` cannot be given new speakers from the recording whose hash is `audioSha`, or null when they
 * can: a transcript this app made from that very recording, with timed parts, not longer than speaker detection
 * takes. Asked of the transcript shown, and again of the exact text a job is about to relabel.
 */
export function speakersTextProblem(text: string, audioSha: string): { problem: string; reason: SpeakersFailure } | null {
  const source = transcriptSource(text);
  const seconds = transcriptSeconds(text);
  if (source === null) return { reason: 'not_this_recording', problem: 'The transcript shown now was not made on this computer from a recording, so its speakers cannot be found again: use Transcribe again.' };
  if (source !== audioSha) return { reason: 'not_this_recording', problem: 'The transcript shown now was made from another recording, so its speakers cannot be found again: use Transcribe again.' };
  if (transcriptParts(text) === 0) return { reason: 'not_this_recording', problem: 'The transcript shown now has no timed parts to put speakers on: use Transcribe again.' };
  if (seconds !== null && seconds > MAX_SPEAKER_SECONDS) return { reason: 'too_long', problem: `The recording is longer than ${MAX_SPEAKER_SECONDS / 3600} hours, too long for speaker detection.` };
  return null;
}

/** Why the speakers of a transcript cannot be found again, when they cannot (see `speakersAgainCheck`). */
export interface SpeakersAgainCheck {
  problem: string | null;
  /** The recording is longer than speaker detection takes. */
  too_long: boolean;
}

const checked = new Map<string, SpeakersAgainCheck>();
const MAX_CHECKED = 500;

/**
 * Whether the speakers of `transcript` in the current version can be found again from `audio`: the version lists it,
 * its bytes are as listed, it is a transcript this app made from that very recording, with timed parts to label, and
 * the recording is not longer than speaker detection takes. Read only. `cached`: for the meeting's page, which asks
 * often; a listed version never changes, so the answer is kept per version, transcript hash and recording hash. Asking
 * for it and running it always check again.
 */
export async function speakersAgainCheck(folder: Folder, audio: { name: string; sha256: string }, transcript: string, cached = false): Promise<SpeakersAgainCheck> {
  const listed = folder.version.files.find((f) => f.name === transcript)?.sha256;
  const key = `${folder.dir}|${folder.version.id}|${transcript}|${listed ?? ''}|${audio.sha256}`;
  const known = cached ? checked.get(key) : undefined;
  if (known) return known;
  const text = listed ? await versionReader(folder, folder.version)(transcript).catch(() => null) : null;
  const found = text === null ? null : speakersTextProblem(text, audio.sha256);
  const result = text === null ? { problem: 'The transcript shown now cannot be read, so its speakers cannot be found again.', too_long: false }
    : { problem: found?.problem ?? null, too_long: found?.reason === 'too_long' };
  if (text !== null) {
    if (checked.size >= MAX_CHECKED) checked.clear();
    checked.set(key, result);
  }
  return result;
}

/**
 * Stops a transcription that waits or runs, or clears one that failed. Nothing it made is kept. With `request` (the
 * identity the page was showing), only that very request: one already stopped in another window, or stopped and asked
 * for again meanwhile, is refused as a stale action and the new one is left alone. `stopped` is called with the request
 * taken away while the meeting's lock is still held: a job claimed before it is the one it names, and none can be
 * claimed after it.
 */
export async function cancelTranscription(ws: string, id: string, request?: string, stopped?: (request: TranscribeRequest) => void): Promise<FolderManifest> {
  return withFolder(ws, id, async (folder) => {
    const t = folder.manifest.transcribe;
    // The page showed a request that is gone or replaced (stopped, dismissed or asked for again in another window):
    // nothing is stopped, and the page is told to look again.
    if (request !== undefined && (!t || requestIdentity(t) !== request)) {
      throw Object.assign(httpError(409, 'This transcription changed in another window, so it was not stopped. Look at it again first.'), { details: { code: 'stale_request' } });
    }
    if (!t) throw httpError(409, 'No transcription of this meeting waits or runs');
    const { transcribe: _gone, ...rest } = folder.manifest;
    await writeManifest(folder, rest);
    stopped?.(t);
    return rest;
  });
}

/** Makes `version` the meeting's current text. Only a version it lists; the record stays as it was reviewed. */
export async function chooseVersion(ws: string, id: string, version: unknown): Promise<FolderManifest> {
  if (typeof version !== 'string') throw httpError(400, 'Invalid version: use one the meeting lists, like v2');
  return withFolder(ws, id, async (folder) => {
    if (!folder.manifest.versions.some((v) => v.id === version)) throw httpError(404, `This meeting has no version ${version}`);
    const next = { ...folder.manifest, current: version };
    await writeManifest(folder, next);
    return next;
  });
}

/** The meetings with a transcription waiting, oldest first. A folder that cannot be read is left out. */
export async function waitingTranscriptions(ws: string): Promise<{ id: string; request: TranscribeRequest; audio: string; dir: string }[]> {
  const root = await workspaceEntry(ws, meetingsRoot(ws)).catch(() => null);
  if (!root) return [];
  const out: { id: string; request: TranscribeRequest; audio: string; dir: string }[] = [];
  for (const name of await fsp.readdir(root).catch(() => [] as string[])) {
    if (!isMeetingId(name)) continue;
    const folder = await readFolder(ws, name);
    if (folder.state === 'ok' && folder.manifest.transcribe?.status === 'pending') {
      out.push({ id: name, request: folder.manifest.transcribe, audio: path.join(folder.audioDir, folder.manifest.transcribe.file), dir: folder.dir });
    }
  }
  return out.sort((a, b) => a.request.requested_at.localeCompare(b.request.requested_at));
}

/**
 * Marks a waiting transcription as this job's, if it is still the very request chosen (`identity`): one stopped and
 * asked for again in between is another request, never claimed on the first one's behalf. Returns the request as
 * claimed, which the job is built from; null when it no longer waits.
 */
export async function claimTranscription(ws: string, id: string, identity: string, job: { generation: string; token: string; model: string; language: string },
  /** What the job was prepared for, from the request as listed: another dashboard may have rewritten it since. */
  expect?: Pick<TranscribeRequest, 'only' | 'base' | 'model'>): Promise<TranscribeRequest | null> {
  return withFolder(ws, id, async (folder) => {
    const t = folder.manifest.transcribe;
    if (t?.status !== 'pending' || requestIdentity(t) !== identity) return null;
    // Rewritten meanwhile (an older dashboard drops `only` and `base`): left waiting, to be prepared again as it is now.
    if (expect && (t.only !== expect.only || t.base !== expect.base || t.model !== expect.model)) return null;
    // The recording must still be the one kept: a changed one fails on its own, the others go on.
    const audio = folder.manifest.audio.find((a) => a.name === t.file);
    const full = audio ? await fileInside(folder.audioDir, audio.name).catch(() => null) : null;
    const sha = full ? (await hashFile(full).catch(() => null))?.sha256 : null;
    if (!audio || sha !== audio.sha256) {
      await writeManifest(folder, { ...folder.manifest, transcribe: { ...t, status: 'failed', error: 'The recording changed or went missing since it was kept.' } });
      return null;
    }
    const claimed: TranscribeRequest = {
      ...t, status: 'running', model: job.model, language: job.language, generation: job.generation, owner: { pid: process.pid, token: job.token }, started_at: new Date().toISOString(),
      // Find speakers again relabels the version it was asked on; one whose base was lost relabels the one shown now.
      ...(t.only === 'speakers' ? { base: t.base ?? folder.manifest.current } : {}),
    };
    runningHere.add(job.generation);
    try {
      await writeManifest(folder, { ...folder.manifest, transcribe: claimed });
    } catch (err) {
      runningHere.delete(job.generation);
      throw err;
    }
    return claimed;
  }).catch(() => null);
}

/** A folder that is gone (the meeting deleted) means the job is no longer its: nothing to write, not an error. */
const unlessGone = (err: { statusCode?: number }) => { if (err.statusCode === 404) return false; throw err; };

const ours = (t: TranscribeRequest | undefined, job: { generation: string; token: string }) =>
  t?.status === 'running' && t.generation === job.generation && t.owner?.token === job.token;

/** False once the transcription is no longer this job's: stopped, or the meeting deleted. */
export async function stillTranscribing(ws: string, id: string, job: { generation: string; token: string }): Promise<boolean> {
  const folder = await readFolder(ws, id).catch(() => null);
  if (!folder) return true; // unreadable for a moment: keep going, publishing checks again
  return folder.state === 'ok' && ours(folder.manifest.transcribe, job);
}

/**
 * Puts this job's transcription back in line, as it was before it started (the engine was needed elsewhere). False
 * when it is no longer this job's; an error when that could not be saved, so the caller never takes it as done.
 */
export async function giveBackTranscription(ws: string, id: string, job: { generation: string; token: string }): Promise<boolean> {
  return withFolder(ws, id, async (folder) => {
    const t = folder.manifest.transcribe;
    if (!t || !ours(t, job)) return false;
    const { generation: _g, owner: _o, started_at: _s, ...rest } = t;
    await writeManifest(folder, { ...folder.manifest, transcribe: { ...rest, status: 'pending' } });
    return true;
  }).catch(unlessGone);
}

/**
 * Records why this job's transcription failed, if it is still this job's. False when it is not; an error when that
 * could not be saved (the folder locked or unwritable), so the job is set aside instead of tried again at once.
 */
export async function failTranscription(ws: string, id: string, job: { generation: string; token: string }, error: string, reason?: SpeakersFailure): Promise<boolean> {
  return withFolder(ws, id, async (folder) => {
    const t = folder.manifest.transcribe;
    if (!t || !ours(t, job)) return false;
    const { generation: _g, owner: _o, reason: _r, ...rest } = t;
    await writeManifest(folder, { ...folder.manifest, transcribe: { ...rest, status: 'failed', error, ...(reason ? { reason } : {}) } });
    return true;
  }).catch(unlessGone);
}

/**
 * Adds the new transcript as the meeting's next version, if the transcription is still this job's and the recording is
 * unchanged: copies of the current version's other files and the new transcript in place of the old one.
 * Written under a draft name and renamed into place, then listed; the current version stays as it is.
 */
export async function publishTranscription(ws: string, id: string, job: { generation: string; token: string }, result: {
  content: Buffer; model: string; language: string;
  /** Speakers told apart: where each speaks alone, and suggestions from remembered voices. */
  speakers?: Pick<VersionSpeakers, 'voices' | 'suggestions'>;
  /**
   * Find speakers again, as the job claimed it: the version whose words it relabelled. Taken from the job, never from
   * the request on disk, which an older dashboard may have rewritten without it while the job ran.
   */
  only?: { base: string };
}): Promise<string | null> {
  return withFolder(ws, id, async (folder) => {
    const m = folder.manifest;
    const t = m.transcribe;
    if (!t || !ours(t, job)) return null;
    const audio = m.audio.find((a) => a.name === t.file);
    const full = audio ? await fileInside(folder.audioDir, audio.name).catch(() => null) : null;
    const only = result.only;
    const failed = async (error: string) => { await writeManifest(folder, { ...m, transcribe: { ...t, status: 'failed', error, ...(only ? { reason: 'changed' as const } : {}) } }); return null; };
    if (!audio || !full || (await hashFile(full)).sha256 !== audio.sha256) return failed('The recording changed or went missing while it was being transcribed.');
    // Find speakers again keeps the words of the version it relabelled; versions never change, so that one is still it.
    const base = only ? m.versions.find((v) => v.id === only.base) : m.versions.find((v) => v.id === m.current)!;
    if (!base) return failed('The version whose speakers were found again is gone.');
    const id_ = nextVersionId(m);
    const draft = path.join(folder.dir, `.${id_}.${randomUUID()}.draft`);
    try {
      await fsp.mkdir(draft);
      const files: FolderVersion['files'] = [];
      for (const f of base.files) {
        if (f.name === t.transcript) continue;
        // From the base version's own folder (for Find speakers again it may not be the current one), as a plain file
        // inside it. Changed or gone on disk, it would fail the same way every time: it fails now and says why.
        const gone = () => failed(`${f.name} of ${base.id} changed or went missing, so it could not be carried over to the new version.`);
        const source = await fileInside(path.join(folder.dir, base.id), f.name).catch(() => null);
        if (!source || !(await fsp.lstat(source).then((st) => st.isFile(), () => false))) return gone();
        const sha = await place(source, path.join(draft, f.name), f.sha256).catch(async (err: NodeJS.ErrnoException) => {
          // Gone during the copy is the same; a failure to write the new version is not, and stays an error.
          if (!(await fsp.lstat(source).then((st) => st.isFile(), () => false))) return null;
          throw err;
        });
        if (!sha) return gone();
        files.push({ name: f.name, sha256: sha });
      }
      await fsp.writeFile(path.join(draft, t.transcript), result.content, { flag: 'wx' });
      const transcriptSha = (await hashFile(path.join(draft, t.transcript))).sha256;
      files.push({ name: t.transcript, sha256: transcriptSha });
      const speakers: VersionSpeakers | undefined = result.speakers?.voices.length
        ? { transcript: t.transcript, transcript_sha256: transcriptSha, voices: result.speakers.voices, ...(result.speakers.suggestions?.items.length ? { suggestions: result.speakers.suggestions } : {}) }
        : undefined;
      // A folder of that name the manifest does not list is a leftover of a crash: it never counts, and goes now.
      const target = path.join(folder.dir, id_);
      await fsp.rm(target, { recursive: true, force: true });
      await fsp.rename(draft, target);
      const { transcribe: _done, ...rest } = m;
      await writeManifest(folder, {
        ...rest,
        versions: [...m.versions, {
          id: id_, at: new Date().toISOString(), made_from: 'transcription', model: result.model, language: only ? base.language ?? result.language : result.language,
          from: { name: audio.name, sha256: audio.sha256 }, ...(only ? { only_speakers: true as const, base: base.id } : {}), files, ...(speakers ? { speakers } : {}),
        }],
      });
      return id_;
    } finally {
      await fsp.rm(draft, { recursive: true, force: true }).catch(() => {});
    }
  });
}

/**
 * After a crash or another dashboard's end: a transcription left running by nobody goes back in line, and drafts,
 * version folders the manifest does not list and converted audio of jobs that are gone are removed. Whether a job of
 * this process still runs is read when the meeting's lock is held, never from a value taken earlier.
 */
export async function recoverTranscriptions(ws: string): Promise<void> {
  const orphaned = (t: TranscribeRequest | undefined) => t?.status === 'running'
    && (t.owner?.pid === process.pid ? !(t.generation && runningHere.has(t.generation)) : !(t.owner && processAlive(t.owner.pid)));
  const root = await workspaceEntry(ws, meetingsRoot(ws)).catch(() => null);
  if (!root) return;
  for (const name of await fsp.readdir(root).catch(() => [] as string[])) {
    if (!isMeetingId(name)) continue;
    const folder = await readFolder(ws, name);
    if (folder.state !== 'ok') continue;
    const t = folder.manifest.transcribe;
    const listed = new Set(folder.manifest.versions.map((v) => v.id));
    const leftovers = (await fsp.readdir(folder.dir).catch(() => [] as string[])).filter((n) => /^v\d{1,4}$/.test(n) && !listed.has(n));
    const drafts = (await fsp.readdir(folder.dir).catch(() => [] as string[])).filter((n) => /^\.v\d{1,4}\..+\.draft$/.test(n));
    const converted = await fsp.readdir(path.join(folder.dir, '.transcribing')).catch(() => [] as string[]);
    if (!orphaned(t) && !leftovers.length && !drafts.length && !converted.length) continue;
    await withFolder(ws, name, async (now) => {
      const r = now.manifest.transcribe;
      if (orphaned(r)) {
        const { generation: _g, owner: _o, started_at: _s, ...rest } = r!;
        await writeManifest(now, { ...now.manifest, transcribe: { ...rest, status: 'pending' } });
      }
      // Converted audio of a job that is no longer running anywhere (as the queue's recovery does for its own).
      const work = path.join(now.dir, '.transcribing');
      const st = await fsp.lstat(work).catch(() => null);
      if (st?.isDirectory() && !st.isSymbolicLink()) {
        for (const n of await fsp.readdir(work)) {
          const m = /^([0-9a-f-]{36})-(\d+)\.wav$/.exec(n);
          const pid = m ? Number(m[2]) : 0;
          const running = pid === process.pid ? runningHere.has(m![1]!) : pid > 0 && processAlive(pid);
          if (!running) await fsp.rm(path.join(work, n), { force: true });
        }
      }
      const known = new Set(now.manifest.versions.map((v) => v.id));
      for (const n of await fsp.readdir(now.dir)) {
        const full = path.join(now.dir, n);
        if (/^v\d{1,4}$/.test(n) && !known.has(n)) await fsp.rm(full, { recursive: true, force: true });
        else if (/^\.v\d{1,4}\..+\.draft$/.test(n)) {
          const st = await fsp.lstat(full).catch(() => null);
          if (st && Date.now() - st.mtimeMs > STALE_DRAFT_MS) await fsp.rm(full, { recursive: true, force: true });
        }
      }
    }).catch(() => {});
  }
}

/** A version's text files, read as text; null for a file it does not list or that is not text. */
function versionReader(folder: Folder, version: FolderVersion): (name: string) => Promise<string | null> {
  return async (name) => {
    const listed = version.files.find((f) => f.name === name);
    if (!listed) return null;
    const full = await fileInside(path.join(folder.dir, version.id), name).catch(() => null);
    if (!full) return null;
    // Only the bytes the version lists: a file changed on disk since is never corrected as if it were that text.
    const bytes = await fsp.readFile(full);
    if (createHash('sha256').update(bytes).digest('hex') !== listed.sha256) throw httpError(409, `${name} in ${version.id} changed since it was kept, so its words cannot be corrected`);
    return decodeText(bytes);
  };
}

/**
 * Whether corrections to the words of a version's transcripts fit, each one in order: null, or why not (turn not
 * found, old text not there, there more than once, across two lines, an original that cannot change with its copy).
 * Reads only: for the review of a correction, before it is approved.
 */
export async function checkTranscriptChanges(ws: string, id: string, version: unknown, changes: unknown): Promise<(string | null)[]> {
  const folder = await readFolder(ws, id);
  if (folder.state !== 'ok') throw httpError(folder.state === 'none' ? 404 : 409, folder.state === 'none' ? 'This meeting has no folder of its own' : `This meeting's folder cannot be used: ${folder.reason}`);
  const v = folder.manifest.versions.find((x) => x.id === version);
  if (!v) throw httpError(404, `This meeting has no version ${String(version)}`);
  return (await applyChanges(changes, versionReader(folder, v))).problems;
}

/**
 * Writes the next version of a meeting's text: `from_version` with exactly these changes (the originals and their
 * readable copies together), and makes it the current one, since approving the correction is the choice. Refused, with
 * nothing written, when `from_version` is not the current version any more or any change does not fit.
 *
 * Finishing again is safe: `receipt` names what is being finished (its caller hashes the confirmed record, the base and
 * the changes). A version this correction already wrote with the same receipt is returned as it is, nothing written and
 * the current version left alone, whatever was chosen since; the same correction with another receipt is refused.
 */
export async function writeCorrectedVersion(ws: string, id: string, input: { from_version: unknown; correction: unknown; changes: unknown; receipt: unknown }): Promise<string> {
  if (typeof input.correction !== 'string' || !/^CU-\d{4}-\d{4}$/.test(input.correction)) throw httpError(400, 'Invalid correction: the id of the correction update');
  if (typeof input.receipt !== 'string' || !/^[0-9a-f]{64}$/.test(input.receipt)) throw httpError(400, 'Invalid receipt: a SHA-256 of what is being finished');
  return withFolder(ws, id, async (folder) => {
    const m = folder.manifest;
    // Written before (a crash between this and the correction's finish, a lost reply): the same, or refused.
    const written = m.versions.find((v) => v.made_from === 'correction' && v.correction === input.correction);
    if (written) {
      if (written.receipt === input.receipt) return written.id;
      // Marked, so a caller never takes it for "nothing was written": a version of this correction exists.
      throw Object.assign(httpError(409, `${input.correction as string} already wrote ${written.id}, from something else than what is finished now: nothing was written`), { written: written.id });
    }
    // Refused after looking: marked `unwritten`, the only refusal that shows no version of this correction exists.
    const unwritten = (err: Error) => Object.assign(err, { unwritten: true });
    if (input.from_version !== m.current) throw unwritten(httpError(409, `This meeting's text changed since the correction started (${m.current} is in use now): start the correction again`));
    const base = m.versions.find((v) => v.id === m.current)!;
    const { files, problems } = await applyChanges(input.changes, versionReader(folder, base)).catch((err: Error & { statusCode?: number }) => {
      throw err.statusCode === 409 ? unwritten(err) : err;
    });
    const wrong = problems.map((p, i) => (p ? `change ${i + 1}: ${p}` : null)).filter(Boolean);
    if (wrong.length) throw unwritten(httpError(409, `These changes no longer fit, so nothing was written: ${wrong.join('; ')}`));
    const next = nextVersionId(m);
    const draft = path.join(folder.dir, `.${next}.${randomUUID()}.draft`);
    try {
      await fsp.mkdir(draft);
      const listed: FolderVersion['files'] = [];
      for (const f of base.files) {
        const changed = files.get(f.name);
        if (changed === undefined) {
          const sha = await place(path.join(folder.versionDir, f.name), path.join(draft, f.name), f.sha256);
          if (!sha) throw new Error(`${f.name} could not be carried over to the new version`);
          listed.push({ name: f.name, sha256: sha });
        } else {
          await fsp.writeFile(path.join(draft, f.name), changed, { flag: 'wx' });
          listed.push({ name: f.name, sha256: (await hashFile(path.join(draft, f.name))).sha256 });
        }
      }
      const target = path.join(folder.dir, next);
      await fsp.rm(target, { recursive: true, force: true });
      await fsp.rename(draft, target);
      await writeManifest(folder, {
        ...m, current: next,
        versions: [...m.versions, { id: next, at: new Date().toISOString(), made_from: 'correction', correction: input.correction as string, base: base.id, receipt: input.receipt as string, files: listed }],
      });
      return next;
    } finally {
      await fsp.rm(draft, { recursive: true, force: true }).catch(() => {});
    }
  });
}

/**
 * Whether a record's speaker names hold for a transcript as it was pinned (`pinned`, its SHA-256). The names were
 * confirmed on one transcript, whose hash the record keeps (`confirmedOn`, from `speakers_evidence`): they hold for
 * that very text, and for a version made from it by correcting words (which keeps the speaker labels), never for a
 * new transcription, which numbers its speakers anew. Decided by hashes, not by which version is current, so another
 * window choosing a version meanwhile changes nothing; listed versions never change. A meeting with no folder never
 * had other versions; a record with no evidence (confirmed before it was kept) is taken at the reviewed text.
 */
export function speakerNamesHold(manifest: FolderManifest | null, file: string, pinned: string, confirmedOn: string | undefined): boolean {
  if (confirmedOn !== undefined && pinned === confirmedOn) return true;
  if (!manifest) return confirmedOn === undefined;
  const sha = (v: FolderVersion | undefined) => v?.files.find((f) => f.name === file)?.sha256;
  const byId = new Map(manifest.versions.map((v) => [v.id, v]));
  const confirmed = (v: FolderVersion) => (confirmedOn !== undefined ? sha(v) === confirmedOn : v.made_from === 'review');
  // From each version holding the pinned text, back through corrections only, to the text the names were confirmed on.
  return manifest.versions.filter((v) => sha(v) === pinned).some((start) => {
    const seen = new Set<string>();
    for (let v: FolderVersion | undefined = start; v && !seen.has(v.id); v = v.made_from === 'correction' && v.base ? byId.get(v.base) : undefined) {
      seen.add(v.id);
      if (confirmed(v)) return true;
    }
    return false;
  });
}

/**
 * Whether a record's speaker names hold for its speakers' transcript `source` in the version a pin came from: the
 * pin's path names the version (`meetings/<id>/vN/…`); that version's own hash of `source` is what is judged, so a
 * readable copy pinned for a WebVTT original is judged by the original. True for a meeting with no folder.
 */
export function speakerNamesHoldForPin(manifest: FolderManifest | null, pinPath: string | undefined, source: string, confirmedOn: string | undefined): boolean {
  // A pin in a meeting's folder needs that folder to judge it: one that could not be read never takes the no-folder way.
  if (!manifest) return !pinPath?.startsWith('meetings/');
  const versionId = pinPath ? /^meetings\/[^/]+\/(v\d{1,4})\//.exec(pinPath)?.[1] : undefined;
  const version = versionId ? manifest.versions.find((v) => v.id === versionId) : undefined;
  const sha = version?.files.find((f) => f.name === source)?.sha256;
  return sha !== undefined && speakerNamesHold(manifest, source, sha, confirmedOn);
}

/**
 * One text file of a meeting's version, read as text, only as the version lists it (its hash is checked). Null when the
 * meeting has no folder, the version or file is not listed, or it is not text. Read only.
 */
export async function readVersionFile(ws: string, id: string, version: string, name: string): Promise<string | null> {
  const folder = await readFolder(ws, id);
  if (folder.state !== 'ok') return null;
  const v = folder.manifest.versions.find((x) => x.id === version);
  return v ? versionReader(folder, v)(name) : null;
}

/** What a click on a version's speakers was made on: refused when any of it changed meanwhile. */
export interface VersionSpeakersTarget { version: unknown; transcript_sha256: unknown }

/** The Transcribe again version whose speakers a click names, as the page saw it. */
function speakersOf(folder: Folder, target: VersionSpeakersTarget): { version: FolderVersion; speakers: VersionSpeakers } {
  if (typeof target.version !== 'string') throw httpError(400, 'Invalid version: use one the meeting lists, like v2');
  const version = folder.manifest.versions.find((v) => v.id === target.version);
  if (!version) throw httpError(404, `This meeting has no version ${target.version}`);
  if (version.made_from !== 'transcription' || !version.speakers) throw httpError(409, 'The speakers of this version were not told apart, so they cannot be named here');
  if (target.transcript_sha256 !== version.speakers.transcript_sha256) throw httpError(409, 'The transcript changed meanwhile; look again');
  return { version, speakers: version.speakers };
}

async function saveSpeakers(folder: Folder, version: FolderVersion, speakers: VersionSpeakers): Promise<FolderManifest> {
  const next = { ...folder.manifest, versions: folder.manifest.versions.map((v) => (v.id === version.id ? { ...v, speakers } : v)) };
  await writeManifest(folder, next);
  return next;
}

/**
 * Names the speakers of a Transcribe again version: `{ "Speaker 2": { name, ref } }`, null to take a name back. The
 * confirm path of a kept meeting, apart from the queue's: only labels that version's transcript has, only for the
 * transcript the page showed. `suggestion`: the click was "Use" on a suggestion, which must still be there, for that
 * person, made with that speaker model; otherwise it is refused as stale.
 */
export async function nameVersionSpeakers(ws: string, id: string, target: VersionSpeakersTarget, names: Record<string, unknown>,
  suggestion?: { label: string; ref: string; model_sha256: string }): Promise<{ manifest: FolderManifest; version: FolderVersion; before: SpeakerName[]; after: SpeakerName[] }> {
  return withFolder(ws, id, async (folder) => {
    const { version, speakers } = speakersOf(folder, target);
    if (suggestion) {
      // Checked as the page shows them: with moved lines, against the verified transcript.
      const text = speakers.moves?.length ? await versionReader(folder, version)(speakers.transcript) : null;
      if (speakers.moves?.length && text === null) throw httpError(409, 'This transcript is not part of the version any more; look again');
      const open = speakers.suggestions?.model_sha256 === suggestion.model_sha256 && openSuggestions(speakers, text).some((i) => i.label === suggestion.label && i.ref === suggestion.ref);
      if (!open) throw httpError(409, 'This suggestion is no longer there; look again');
    }
    // Its labels, and any a line was moved to: a new speaker made by moving a line can be named too.
    const labels = new Set([...speakers.voices.map((v) => v.label), ...(speakers.moves ?? []).map((m) => m.to)]);
    const before = speakers.names ?? [];
    const named = new Map(before.map((n) => [n.label, n] as const));
    for (const [label, value] of Object.entries(names)) {
      if (!SPEAKER_LABEL.test(label) || !labels.has(label)) throw httpError(400, `This transcript has no ${label}`);
      if (value === null) { named.delete(label); continue; }
      const [person] = parseSpeakerNames([{ ...(value && typeof value === 'object' ? value : {}), label }]);
      if (!person) throw httpError(400, `Invalid name for ${label}`);
      named.set(label, person);
    }
    if (named.size > MAX_SPEAKER_NAMES) throw httpError(400, `At most ${MAX_SPEAKER_NAMES} speakers can be named in one transcript`);
    const after = [...named.values()];
    const { names: _old, ...rest } = speakers;
    const manifest = await saveSpeakers(folder, version, after.length ? { ...rest, names: after } : rest);
    return { manifest, version: manifest.versions.find((v) => v.id === version.id)!, before, after };
  });
}

/**
 * What a click on the speakers of a reviewed recording's original transcript was made on. `update`: the update the
 * meeting belongs to, as the page's detail found it; a folder another update owns is refused.
 */
export interface OriginalSpeakersTarget { version: unknown; recording: unknown; transcript_sha256: unknown; update?: string }

/**
 * A naming request's names, checked before anything is read or written: an object of labels, each a name (and an
 * optional stakeholder ref, never silently dropped) or null. Anything else is refused.
 */
export function checkedNames(raw: unknown): Record<string, { name: string; ref?: string } | null> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw httpError(400, 'Invalid names: an object of speaker labels');
  const entries = Object.entries(raw as Record<string, unknown>);
  if (entries.length > MAX_SPEAKER_NAMES) throw httpError(400, `At most ${MAX_SPEAKER_NAMES} speakers can be named in one transcript`);
  const out: Record<string, { name: string; ref?: string } | null> = {};
  for (const [label, value] of entries) {
    if (!SPEAKER_LABEL.test(label)) throw httpError(400, `This transcript has no ${label}`);
    if (value === null) { out[label] = null; continue; }
    const o = (value && typeof value === 'object' && !Array.isArray(value) ? value : null) as Record<string, unknown> | null;
    if (!o || typeof o['name'] !== 'string' || !o['name'].trim() || o['name'].length > 500) throw httpError(400, `Invalid name for ${label}`);
    if (o['ref'] !== undefined && (typeof o['ref'] !== 'string' || !/^(STK-\d{4}|me)$/.test(o['ref']))) throw httpError(400, `Invalid person for ${label}: a stakeholder id like STK-0001, or me`);
    out[label] = { name: o['name'], ...(typeof o['ref'] === 'string' ? { ref: o['ref'] } : {}) };
  }
  return out;
}

/**
 * What the meeting's update recorded of one recording (its digest's `recordings`): for a v1 written before its
 * originals were kept, the entry naming starts from, with the names the user gave in the queue. Used once: after the
 * first change the entry is stored, so a name taken back stays taken back.
 */
export interface OriginalSeed { source: { name: string; sha256: string }; audio: string | null; transcript: string; transcript_sha256: string; names: SpeakerName[]; moves?: LineMove[] }

/** A recording as the request names it: a plain file name, never a path. */
export function recordingName(value: unknown): string {
  if (typeof value !== 'string' || !value || value.length > 255 || path.basename(value) !== value || value.startsWith('.')) throw httpError(400, 'Invalid recording: the name of one of the meeting\'s recordings');
  return value;
}

/**
 * Names the speakers of one recording's original transcript in the reviewed version: `{ "Speaker 2": { name, ref } }`,
 * null to take a name back. Apart from the confirmed record and its hash, which stay as they are; no file of the
 * version changes. The recording is chosen by its name as queued (two can both have a "Speaker 1"); only labels its
 * transcript really has, and only for the transcript the page showed (its hash, checked against the bytes on disk).
 */
export async function nameOriginalSpeakers(ws: string, id: string, target: OriginalSpeakersTarget, rawNames: unknown,
  seed: (recording: string) => OriginalSeed | null,
  suggestion?: { label: string; ref: string; model_sha256: string }): Promise<{ manifest: FolderManifest; version: FolderVersion; original: OriginalSpeakers; before: SpeakerName[]; after: SpeakerName[] }> {
  if (typeof target.version !== 'string') throw httpError(400, 'Invalid version: use one the meeting lists, like v1');
  const recording = recordingName(target.recording);
  if (typeof target.transcript_sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(target.transcript_sha256)) throw httpError(400, 'Invalid transcript_sha256');
  const names = checkedNames(rawNames);
  return withFolder(ws, id, async (folder) => {
    const { version, original, text } = await originalTarget(folder, target, recording, seed);
    // "Use" on a suggestion: it must still be there, open, for that person, made with that speaker model.
    if (suggestion && !openOriginalSuggestions(original).some((i) => i.label === suggestion.label && i.ref === suggestion.ref && original.suggestions?.model_sha256 === suggestion.model_sha256)) {
      throw httpError(409, 'This suggestion is no longer there; look again');
    }
    // Only labels the verified text has, and any a line was moved to: a stored stretch never makes a label nameable.
    const labels = labelsWithMoves(text, original.moves ?? []);
    const before = (original.names ?? []).filter((n) => labels.has(n.label));
    const named = new Map(before.map((n) => [n.label, n] as const));
    for (const [label, value] of Object.entries(names)) {
      if (!SPEAKER_LABEL.test(label) || !labels.has(label)) throw httpError(400, `This transcript has no ${label}`);
      if (value === null) { named.delete(label); continue; }
      const [person] = parseSpeakerNames([{ ...(value && typeof value === 'object' ? value : {}), label }]);
      if (!person) throw httpError(400, `Invalid name for ${label}`);
      named.set(label, person);
    }
    if (named.size > MAX_SPEAKER_NAMES) throw httpError(400, `At most ${MAX_SPEAKER_NAMES} speakers can be named in one transcript`);
    // In the transcript's order, so a reload shows them as they were saved whatever order they were given in.
    const after = [...named.values()].sort((a, b) => Number(a.label.slice(8)) - Number(b.label.slice(8)));
    const { names: _old, ...rest } = original;
    const next: OriginalSpeakers = after.length ? { ...rest, names: after } : rest;
    const manifest = await saveOriginal(folder, version, next);
    return { manifest, version: manifest.versions.find((v) => v.id === version.id)!, original: next, before, after };
  });
}

/**
 * The reviewed version's original transcript of one recording that a click was made on, with its verified text. A v1
 * kept before its originals were starts from what its update recorded (`seed`). Refused when it changed meanwhile.
 */
async function originalTarget(folder: Folder, target: OriginalSpeakersTarget, recording: string, seed: (recording: string) => OriginalSeed | null): Promise<{ version: FolderVersion; original: OriginalSpeakers; text: string }> {
  if (target.update !== undefined && folder.manifest.update_id !== target.update) throw httpError(409, 'This meeting\'s folder belongs to another review; open the meeting again');
  const version = folder.manifest.versions.find((v) => v.id === target.version);
  if (!version) throw httpError(404, `This meeting has no version ${String(target.version)}`);
  if (version.made_from !== 'review') throw httpError(409, 'Only the reviewed version\'s transcripts are named by recording');
  let original = version.originals?.find((o) => o.source.name === recording);
  if (!original) {
    const s = seed(recording);
    if (!s) throw httpError(404, 'This meeting has no such recording');
    // Only a transcript this folder's reviewed version lists, by name and hash: a stale record is never written.
    if (!version.files.some((f) => f.name === s.transcript && f.sha256 === s.transcript_sha256)) throw httpError(409, 'This recording\'s transcript is not the one kept for the meeting; look again');
    const from = s.audio ? folder.manifest.audio.find((a) => a.name === s.audio && a.sha256 === s.source.sha256) ?? null : null;
    original = { source: s.source, from, transcript: s.transcript, transcript_sha256: s.transcript_sha256, voices: [], ...(s.names.length ? { names: s.names } : {}), ...(s.moves?.length ? { moves: s.moves } : {}) };
  }
  if (target.transcript_sha256 !== original.transcript_sha256) throw httpError(409, 'The transcript changed meanwhile; look again');
  // Its bytes as the version lists them: a transcript changed on disk is never named as if it were that text.
  const text = await versionReader(folder, version)(original.transcript);
  if (text === null) throw httpError(409, 'This transcript is not part of the reviewed version any more; look again');
  return { version, original, text };
}

async function saveOriginal(folder: Folder, version: FolderVersion, next: OriginalSpeakers): Promise<FolderManifest> {
  const others = version.originals ?? [];
  const originals = others.some((o) => o.source.name === next.source.name) ? others.map((o) => (o.source.name === next.source.name ? next : o)) : [...others, next];
  const manifest = { ...folder.manifest, versions: folder.manifest.versions.map((v) => (v.id === version.id ? { ...v, originals } : v)) };
  await writeManifest(folder, manifest);
  return manifest;
}

/** What a line move did: the labels it moved between, and whether the line just left its own label (not a move back or on). */
export interface LineMoved { from: string; to: string; left: boolean; index: number }

/** The moves after a request, or the request refused: stale (409) or wrong (400). */
function movedLines(text: string, moves: readonly LineMove[], request: LineMoveRequest): { moves: LineMove[]; moved: LineMoved } {
  const result = withLineMove(text, moves, request);
  if ('stale' in result) throw httpError(409, result.stale);
  if ('invalid' in result) throw httpError(400, result.invalid);
  const was = moves.some((m) => m.index === request.part.index);
  const now = result.moves.some((m) => m.index === request.part.index);
  return { moves: result.moves, moved: { from: result.from, to: result.to, left: !was && now, index: request.part.index } };
}

function checkedMove(raw: unknown): LineMoveRequest {
  const request = parseLineMoveRequest(raw);
  if (typeof request === 'string') throw httpError(400, request);
  return request;
}

/**
 * Moves one line of a Transcribe again version's transcript to another speaker (`to`: a label or `new`), or back to its
 * own label. Only for the transcript the page showed and the line as it saw it; the transcript file never changes.
 */
export async function moveVersionLine(ws: string, id: string, target: VersionSpeakersTarget, raw: unknown): Promise<{ manifest: FolderManifest; version: FolderVersion; moved: LineMoved }> {
  const request = checkedMove(raw);
  return withFolder(ws, id, async (folder) => {
    const { version, speakers } = speakersOf(folder, target);
    const text = await versionReader(folder, version)(speakers.transcript);
    if (text === null) throw httpError(409, 'This transcript is not part of the version any more; look again');
    const { moves, moved } = movedLines(text, speakers.moves ?? [], request);
    // A label only a move made goes with its last line, and its name with it.
    const names = namesAfterMove(speakers.names ?? [], text, speakers.moves ?? [], moves);
    const { moves: _old, names: _names, ...rest } = speakers;
    const manifest = await saveSpeakers(folder, version, { ...rest, ...(names.length ? { names } : {}), ...(moves.length ? { moves } : {}) });
    return { manifest, version: manifest.versions.find((v) => v.id === version.id)!, moved };
  });
}

/** The same for one recording's original transcript in the reviewed version, chosen by the recording as queued. */
export async function moveOriginalLine(ws: string, id: string, target: OriginalSpeakersTarget, raw: unknown,
  seed: (recording: string) => OriginalSeed | null): Promise<{ manifest: FolderManifest; original: OriginalSpeakers; moved: LineMoved }> {
  if (typeof target.version !== 'string') throw httpError(400, 'Invalid version: use one the meeting lists, like v1');
  const recording = recordingName(target.recording);
  if (typeof target.transcript_sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(target.transcript_sha256)) throw httpError(400, 'Invalid transcript_sha256');
  const request = checkedMove(raw);
  return withFolder(ws, id, async (folder) => {
    const { version, original, text } = await originalTarget(folder, target, recording, seed);
    const { moves, moved } = movedLines(text, original.moves ?? [], request);
    const names = namesAfterMove(original.names ?? [], text, original.moves ?? [], moves);
    const { moves: _old, names: _names, ...rest } = original;
    const next: OriginalSpeakers = { ...rest, ...(names.length ? { names } : {}), ...(moves.length ? { moves } : {}) };
    return { manifest: await saveOriginal(folder, version, next), original: next, moved };
  });
}

/**
 * The reviewed version and one recording's original in it, as a click on a suggestion was made: the same checks as
 * naming (the update owning the folder, the version, the recording, the transcript the page showed), but only for an
 * original already stored (a suggestion is never on a seed).
 */
function storedOriginal(folder: Folder, target: OriginalSpeakersTarget): { version: FolderVersion; original: OriginalSpeakers } {
  if (typeof target.version !== 'string') throw httpError(400, 'Invalid version: use one the meeting lists, like v1');
  const recording = recordingName(target.recording);
  if (target.update !== undefined && folder.manifest.update_id !== target.update) throw httpError(409, 'This meeting\'s folder belongs to another review; open the meeting again');
  const version = folder.manifest.versions.find((v) => v.id === target.version);
  if (!version) throw httpError(404, `This meeting has no version ${target.version}`);
  if (version.made_from !== 'review') throw httpError(409, 'Only the reviewed version\'s transcripts are named by recording');
  const original = version.originals?.find((o) => o.source.name === recording);
  if (!original) throw httpError(409, 'This suggestion is no longer there; look again');
  if (target.transcript_sha256 !== original.transcript_sha256) throw httpError(409, 'The transcript changed meanwhile; look again');
  return { version, original };
}

/**
 * "Not them" on a reviewed recording's original: hides one suggestion. Nothing about the voice is kept or learned.
 * Only the very suggestion the page showed: still open (its label not named meanwhile), for that person, made with that
 * speaker model, on the transcript as the version lists it; otherwise refused, and nothing changes.
 */
export async function dismissOriginalSuggestion(ws: string, id: string, target: OriginalSpeakersTarget, label: unknown,
  shown: { ref: unknown; model_sha256: unknown }): Promise<FolderManifest> {
  return withFolder(ws, id, async (folder) => {
    const { version, original } = storedOriginal(folder, target);
    const open = openOriginalSuggestions(original).some((i) => i.label === label && i.ref === shown.ref) && original.suggestions?.model_sha256 === shown.model_sha256;
    if (!open || !original.suggestions) throw httpError(409, 'This suggestion is no longer there; look again');
    if (await versionReader(folder, version)(original.transcript) === null) throw httpError(409, 'This transcript is not part of the reviewed version any more; look again');
    const items = original.suggestions.items.filter((i) => i.label !== label);
    const { suggestions: _s, ...rest } = original;
    const next: OriginalSpeakers = items.length ? { ...rest, suggestions: { model_sha256: original.suggestions.model_sha256, items } } : rest;
    const originals = (version.originals ?? []).map((o) => (o.source.name === original.source.name ? next : o));
    const manifest = { ...folder.manifest, versions: folder.manifest.versions.map((v) => (v.id === version.id ? { ...v, originals } : v)) };
    await writeManifest(folder, manifest);
    return manifest;
  });
}

/** The open suggestions of a reviewed recording's original: not for a label already named. Read only. */
export function openOriginalSuggestions(original: OriginalSpeakers | undefined): SpeakerSuggestion[] {
  const named = new Set((original?.names ?? []).map((n) => n.label));
  return (original?.suggestions?.items ?? []).filter((i) => !named.has(i.label));
}

/**
 * Takes the speakers a confirmed record names as names of the reviewed version's originals, for a folder that already
 * exists (one written before, or a correction that finished later): F2, name each speaker once. Fill only: a label
 * named in the folder keeps its name, and a record version taken once (`record_fills`) is never taken again, so a name
 * the user removed afterwards is not given back by a retry. Under the folder's lock, re-read there.
 *
 * Only for a folder of `updateId`, only for a transcript the reviewed version lists with the hash the record was
 * confirmed on, only labels its verified text has, never for a transcript in `shared` (several recordings name it).
 * A recording without an entry yet starts from its seed (the names its update recorded), as naming does. Never
 * remembers a voice. Returns the labels filled, by recording; null when the folder was not this update's, had taken
 * this record version already, or nothing could be decided now.
 *
 * `current` says which record counts, read again **under the lock**: a correction finishing meanwhile (which writes
 * its version under the same lock) is never overtaken by a fill decided before it.
 */
export async function fillOriginalNames(ws: string, id: string, updateId: string,
  current: () => Promise<{ confirmed: ConfirmedSpeakers; seeds: OriginalSeed[]; shared: ReadonlySet<string> } | null>): Promise<Record<string, string[]> | null> {
  return withFolder(ws, id, async (folder) => {
    if (folder.manifest.update_id !== updateId) return null;
    const version = folder.manifest.versions.find((v) => v.made_from === 'review');
    const now = version ? await current() : null;
    if (!version || !now || version.record_fills?.includes(now.confirmed.key)) return null;
    const { confirmed, seeds, shared } = now;
    const stored = version.originals ?? [];
    const seeded = seeds.filter((s) => !stored.some((o) => o.source.name === s.source.name)).map((s): OriginalSpeakers => ({
      source: s.source, from: s.audio ? folder.manifest.audio.find((a) => a.name === s.audio && a.sha256 === s.source.sha256) ?? null : null,
      transcript: s.transcript, transcript_sha256: s.transcript_sha256, voices: [], ...(s.names.length ? { names: s.names } : {}),
      ...(s.moves?.length ? { moves: s.moves } : {}),
    }));
    const read = versionReader(folder, version);
    const filled: Record<string, string[]> = {};
    const originals: OriginalSpeakers[] = [...stored];
    for (const o of [...stored, ...seeded]) {
      if (shared.has(o.transcript) || !version.files.some((f) => f.name === o.transcript && f.sha256 === o.transcript_sha256)) continue;
      const text = await read(o.transcript).catch(() => null);
      // A transcript the record names speakers of that cannot be read now (moved, being restored): nothing is taken
      // yet, so a later try still can, and the record version stays untaken.
      if (text === null && confirmed.evidence[o.transcript] === o.transcript_sha256 && confirmed.speakers.some((sp) => sp.source === o.transcript)) return null;
      if (text === null) continue;
      // Its labels with the lines moved in it: a line moved to a new speaker makes a label the record may name.
      const labels = labelsWithMoves(text, o.moves ?? []);
      const add = confirmedNames(confirmed, o.transcript, o.transcript_sha256, labels);
      const { names, filled: labelsFilled } = fillNames((o.names ?? []).filter((n) => labels.has(n.label)), add);
      if (!labelsFilled.length) continue;
      filled[o.source.name] = labelsFilled;
      const next: OriginalSpeakers = { ...o, names };
      const at = originals.findIndex((x) => x.source.name === o.source.name);
      if (at >= 0) originals[at] = next; else originals.push(next);
    }
    const manifest = {
      ...folder.manifest,
      versions: folder.manifest.versions.map((v) => (v.id === version.id ? { ...v, ...(originals.length ? { originals } : {}), record_fills: withRecordFill(v.record_fills, confirmed.key) } : v)),
    };
    await writeManifest(folder, manifest);
    return filled;
  });
}

/** "Not them": hides one suggestion of a version. Nothing about the voice is kept or learned from it. */
export async function dismissVersionSuggestion(ws: string, id: string, target: VersionSpeakersTarget, label: unknown): Promise<FolderManifest> {
  return withFolder(ws, id, async (folder) => {
    const { version, speakers } = speakersOf(folder, target);
    if (!speakers.suggestions?.items.some((i) => i.label === label)) throw httpError(409, 'This suggestion is no longer there; look again');
    const items: SpeakerSuggestion[] = speakers.suggestions.items.filter((i) => i.label !== label);
    const { suggestions: _s, ...rest } = speakers;
    return saveSpeakers(folder, version, items.length ? { ...rest, suggestions: { model_sha256: speakers.suggestions.model_sha256, items } } : rest);
  });
}

/**
 * The speakers of a version, read only, with the open suggestions: not for a label already named, nor, with the
 * version's transcript `text`, for one a moved line's time overlaps (the suggestion may rest on that line). The page
 * shows these, and Use is checked against the very same.
 */
export function openSuggestions(speakers: VersionSpeakers | undefined, text: string | null = null): SpeakerSuggestion[] {
  const named = new Set((speakers?.names ?? []).map((n) => n.label));
  const touched = new Set(speakers && text !== null && speakers.moves?.length ? moveEffects(speakers.voices, text, speakers.moves).touched : []);
  return (speakers?.suggestions?.items ?? []).filter((i) => !named.has(i.label) && !touched.has(i.label));
}
