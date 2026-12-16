import * as fsp from 'fs/promises';
import * as path from 'path';
import { createHash, randomUUID } from 'crypto';
import { EventEmitter } from 'events';
import { MeetingDigestService, QueuedMeeting, RecordingState, nextRecording, withoutDraft, namesFor, movesFor, voicesFor, parseSpeakerNames, SPEAKER_LABEL, suggestionsFor, MAX_SPEAKER_NAMES } from './meetingDigestService';
import { TranscriptionModelService, CATALOG, languagesFor, runnableModel, SPEAKER_MODEL, untestedGpu } from './transcriptionModels';
import type { LanguageChange } from './transcription/languages';
import { hasWords } from './transcription/repeats';
import { forgetSpeed, ranOnGpu } from './transcription/speedTest';
import { expectedSpeakers } from './transcription/speakerJob';
import { GPU_FAILURES } from './transcription/whisperHelper';
import { TranscriptionEngine, Segment, engineEvents, setLiveRoomMaker, voicesOfLabels, type TranscribeOptions } from './transcription/engine';
import { relabelTranscript, speakersLine } from './transcription/relabel';
import { hashFile } from '../utils/fileHash';
import { HeldLock, readLock, tryLock, unlock } from '../utils/fileLock';
import { processAlive } from './runState';
import { WorkspaceService, withWorkspacePath } from './workspace';
import { atomicWrite } from '../utils/atomicWrite';
import { clock } from '../utils/transcript';
import { fileInside } from '../utils/files';
import { readFolder, SPEAKERS_FAILURE_TEXT, type SpeakersFailure } from './meetingFolder';
import { convertToWav } from './transcription/convert';
import { VoiceprintService } from './voiceprints/service';
import type { RecordingVoice } from './transcription/engine';
import { labelsWithMoves, moveEffects, namesAfterMove, parseLineMoveRequest, withLineMove, type SpeakerSuggestions } from './speakerData';
import { cancelTranscription, claimTranscription, endTranscriptionJob, failTranscription, giveBackTranscription, publishTranscription, recoverTranscriptions, requestIdentity, stillTranscribing, waitingTranscriptions, readVersionFile, speakersTextProblem } from './meetingVersions';

/**
 * Transcribes the recordings in the meeting queue, one at a time, on this computer.
 *
 * A meeting with a recording waits in the queue until its transcript is made. On each routine check (once a
 * minute, also when the digest is switched off) and right after a meeting is queued, the job picks the oldest
 * queued recording that waits and transcribes it with the model chosen in Settings > Transcription. Meetings the user
 * chose "Transcribe next" for (`transcribe_first_at`) go first, the latest choice first (see `inTranscriptionOrder`):
 *
 * - **Claim**, under the queue lock: the meeting is queued, not on hold and not held by a digest being made; the
 *   recording still has its hash; it becomes `running` with a new generation and this process as its owner.
 * - **Work**, without the lock: a recording that is not WAV is converted first (on a Mac, with its own
 *   `afconvert`), then the engine transcribes it in its worker.
 * - **Publish**, under the queue lock: only if the meeting is still there, not held by a digest, and the recording
 *   is still `running` with the same generation and owner and the same hash. The transcript becomes a file of the
 *   meeting (`<name>.transcript.md`), and the recording `done`, or `partial` when the job stopped part way or found
 *   no speech in more than a minute of audio: a partial transcript waits for "Use this transcript" or "Try again".
 *
 * One job runs across every dashboard on this workspace (`.situation-board/routines/transcription.lock`, held for
 * the whole job). Stop revokes the job's generation, so whatever it finds is never published. "Transcribe now" revokes
 * it the same way, but puts the recording back to `pending`, in line right after the chosen meeting. A recording left
 * `running` by a dashboard that is gone goes back to `pending`. The recording itself is always kept.
 */

/** No words in more than this much audio makes a transcript suspicious: it is kept as partial, not used. */
const EMPTY_AUDIO_SECONDS = 60;

/** Why a transcript without words is only partial. Parts without words mean speech the model could not read. */
function noWords(model: string, parts: number): string {
  if (parts === 0) return 'No speech was found in more than a minute of audio.';
  const name = CATALOG.find((m) => m.id === model)?.name ?? model;
  return `No words were found in more than a minute of speech. ${name} may not know the meeting's language: choose another model or the language in Settings > Transcription, then try again.`;
}
/** Progress reaches the dashboard at most this often. */
const NOTIFY_MS = 1000;
/**
 * How often a running job checks it is still wanted: a Stop or a removal from another dashboard ends it. And how often
 * at most it writes its progress for the other dashboards (a new step is written at once). Tests shorten them.
 */
export const transcriptionTimings = { ownerCheckMs: 15_000, progressFileMs: 3000 };

/** What converts a recording that is not WAV (the Mac's own converter). Tests put a converter they can hold in its place. */
export const transcriptionConverter = { toWav: convertToWav };

/** Where the job's progress waits for the other dashboards on this workspace, next to its lock. */
export const PROGRESS_FILE = 'transcription-progress.json';

/**
 * The step a job is in. Converting a recording that is not WAV, finding who speaks (with Speakers on), loading the
 * model, then transcribing: only that last step has `done` and `total`, seconds of audio.
 */
export type TranscriptionPhase = 'converting' | 'speakers' | 'loading' | 'transcribing';
const PHASES: readonly TranscriptionPhase[] = ['converting', 'speakers', 'loading', 'transcribing'];

export interface TranscriptionProgress {
  meeting: string; file: string; done: number; total: number; started_at: string;
  phase: TranscriptionPhase;
  /** When the job entered its step: how long a step without progress has run, and the pace of transcribing. */
  phase_started_at: string;
  /** How far finding who speaks got, 0 to 1, when the speaker library says. */
  phase_part?: number;
  /** Read from another dashboard's progress file: that dashboard runs the job. */
  elsewhere?: true;
  /** The job's generation, from `progress()`: what "Transcribe now" names as the job it stops. */
  generation?: string;
}

const startProgress = (meeting: string, file: string): TranscriptionProgress => {
  const now = new Date().toISOString();
  return { meeting, file, done: 0, total: 0, started_at: now, phase: 'loading', phase_started_at: now };
};

/** Notices for the dashboard when a transcription starts, moves or ends. */
export const meetingTranscriptionEvents = new EventEmitter();

interface Job { meeting: string; file: string; generation: string; token: string; abort: AbortController; progress: TranscriptionProgress; lock: HeldLock; model: string; language: string; changes: LanguageChange[]; speakers: boolean; speakerNote?: string;
  /** Why it was made with another model than the one asked for (the GPU failed, so the CPU made it). */
  engineNote?: string;
  /** It found the engine busy and went back in line: it waits for the engine to come free, not for this job's end. */
  engineBusy?: boolean;
  /** How many times the engine had come free when this job started (see `frees`). */
  frees: number;
  /** Its result could not be saved. */
  unsaved?: boolean;
  /** The speakers diarization found, with their clean stretches (and voice means, when known voices were compared). */
  voices?: RecordingVoice[];
  /** "Sounds like" suggestions for them, from the voices remembered on this computer. */
  suggestions?: Omit<SpeakerSuggestions, 'transcript_sha256'>;
  /** A Transcribe again stopped for a recording that needed the engine: it goes back in line, never fails. */
  yielded?: boolean;
  /** Its progress file: when it was last written, a write waiting for its turn, the writes in order, and whether it ended. */
  saving?: { at: number; timer?: ReturnType<typeof setTimeout>; chain: Promise<void>; ended: boolean };
  /** The workspace it belongs to: a recording may start in another one, after a switch. */
  workspace: string;
  /**
   * Transcribe again of a reviewed meeting: its recording in the meeting's folder, and the transcript the new version
   * replaces. Absent for a recording in the queue.
   */
  folder?: { dir: string; audio: string; transcript: string };
  /** Find speakers again (#481): only speaker detection, its labels put on the lines of version `base`'s transcript. */
  only?: { base: string };
  /** Find speakers again: the relabelled transcript, once made. */
  relabelled?: string }
/** The job this dashboard runs; null when none. */
let active: Job | null = null;
/**
 * The Transcribe again claimed by the check under way, until it becomes the active job or is given back; `stopped`
 * when a Stop came in meanwhile, so it ends at once. Only one claim runs at a time (the transcription lock).
 */
let pendingClaim: { generation: string; stopped: boolean } | null = null;
/** Checks still choosing a job; tests wait for them too. */
let ticking = 0;
/** Recordings whose live transcript is about to start: no transcription starts meanwhile. */
let heldForLive = 0;
/** Checks choosing a recording to transcribe, past the first look: a recording waits for them. */
let claiming = 0;
/** How long a recording waits for a stopped transcription's worker to end before it goes without a live transcript. */
const YIELD_WAIT_MS = 20_000;

/** Times the engine came free: a job that found it busy can tell whether that happened while it was ending. */
let frees = 0;
/**
 * Recordings whose result could not be saved, until when they are left aside: recovery puts them back in line, and
 * without this the oldest one would be taken first every time, so the meetings after it would never get a turn.
 */
const setAside = new Map<string, number>();
const SET_ASIDE_MS = 10 * 60 * 1000;

const digest = new MeetingDigestService();

function httpError(status: number, message: string): Error {
  return Object.assign(new Error(message), { statusCode: status });
}

/** Waits, up to `deadline`, for checks choosing a recording: each either makes its job the running one or gives it back. */
async function claimsSettled(deadline: number): Promise<void> {
  while (claiming > 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
}

/** Why a queued recording cannot be transcribed as it was added (unreadable, or changed since), or null when it can. */
async function recordingProblem(folder: string, file: { name: string; sha256: string }): Promise<string | null> {
  const read = await fileInside(folder, file.name).then(hashFile).catch((err: Error) => err);
  return read instanceof Error ? `The recording cannot be read (${read.message}); remove the meeting and add it again.`
    : read.sha256 !== file.sha256 ? 'The recording changed since it was added; remove the meeting and add it again.' : null;
}

/** A running recording back in line, as it was before it started: no owner, no generation, nothing it found. */
function backInLine(r: RecordingState): RecordingState {
  const { owner: _owner, generation: _generation, started_at: _started, ...rest } = r;
  return { ...rest, status: 'pending' };
}

/**
 * The order recordings are taken in: meetings chosen with "Transcribe next" first, the latest choice first (the last
 * click wins), then the queue's own order, oldest first. A chosen meeting that cannot run now (a model not downloaded,
 * a result set aside) is skipped by the claim like any other, so it never holds up the rest.
 */
export function inTranscriptionOrder<T extends Pick<QueuedMeeting, 'id' | 'transcribe_first_at'>>(meetings: T[]): T[] {
  const first = meetings.filter((m) => m.transcribe_first_at)
    .sort((a, b) => b.transcribe_first_at!.localeCompare(a.transcribe_first_at!) || a.id.localeCompare(b.id));
  return [...first, ...meetings.filter((m) => !m.transcribe_first_at)];
}

const languageWords = (language: string) => (language === 'auto' ? 'detected for each part' : language);
/** For example `detected for each part, ja from 00:12:30`. */
const languageLine = (language: string, changes: LanguageChange[]) =>
  [languageWords(language), ...changes.map((c) => `${languageWords(c.language)} from ${clock(c.at)}`)].join(', ');

/** A readable transcript of a recording, in the same shape as the copies of WebVTT transcripts. */
export function audioTranscriptMarkdown(source: string, hash: string, model: string, language: string, seconds: number, segments: Segment[], complete: boolean, changes: LanguageChange[] = [], changesLate = false, speakerNote: string | null = null, engineNote: string | null = null): string {
  const body = segments.map((s, i) => `#${i + 1} [${clock(s.start)} → ${clock(s.end)}]${s.speaker ? ` Speaker ${s.speaker}` : ''}\n  ${s.text.replace(/\n+/g, ' ')}`).join('\n\n');
  const voices = new Set(segments.map((s) => s.speaker).filter(Boolean)).size;
  let longest = 2;
  for (const m of body.matchAll(/`+/g)) longest = Math.max(longest, m[0].length);
  const fence = '`'.repeat(longest + 1);
  const name = CATALOG.find((c) => c.id === model)?.name ?? model;
  return [
    `# Transcript: ${source}`,
    '',
    `Made on this computer from the recording \`${source}\` with ${name} (language: ${languageLine(language, changes)}${changesLate ? ' as asked, but parts around a change may be in the language before it' : ''}). Source SHA-256: \`${hash}\`.`,
    '',
    `- Length: ${clock(seconds)}, ${segments.length} parts with speech`,
    speakersLine(voices, speakerNote),
    ...(engineNote ? [`- ${engineNote}`] : []),
    '',
    complete
      ? '**Complete.** Every part of the recording with speech is below.'
      : '**Partial.** The transcription stopped part way, or found little speech. Listen to the recording for what is missing.',
    '',
    'Each part starts with a line `#number [start → end]`; what was said follows, indented by two spaces.',
    '',
    `${fence}text`,
    body,
    fence,
    '',
  ].join('\n');
}

export class MeetingTranscriptionService {
  constructor(
    private readonly queue = digest,
    private readonly models = new TranscriptionModelService(),
    private readonly engine = new TranscriptionEngine(),
    private readonly voiceprints = new VoiceprintService(),
  ) {}

  /** Whether a model's files are here, for `untestedGpu`. */
  private readonly isInstalled = async (id: string): Promise<boolean> => Boolean(await this.models.installedPath(id));

  /** The transcription running in this dashboard, with its progress, in whichever workspace it belongs to. */
  progress(): TranscriptionProgress | null {
    return active ? { ...active.progress, generation: active.generation } : null;
  }

  /**
   * The transcription this dashboard runs for the workspace in use now; null when none, or when its job belongs to
   * another workspace (one it started in before a switch): that one's meeting ids and files mean nothing here.
   */
  progressHere(): TranscriptionProgress | null {
    const job = active;
    return job && job.workspace === new WorkspaceService().getWorkspacePath() ? { ...job.progress, generation: job.generation } : null;
  }

  /**
   * The transcription running in another dashboard on this workspace, from the progress file its job writes. Believed
   * only while that dashboard still holds the transcription lock and is alive, and the recording it names is
   * `running` in the queue with the same generation and owner: a file left behind is never shown. Null otherwise.
   */
  async progressElsewhere(): Promise<TranscriptionProgress | null> {
    const routines = await this.queue.routinesFolder();
    let saved: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(await fsp.readFile(path.join(routines, PROGRESS_FILE), 'utf-8'));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
      saved = parsed as Record<string, unknown>;
    } catch { return null; }
    const text = (k: string) => (typeof saved[k] === 'string' && saved[k] ? saved[k] as string : null);
    const count = (k: string) => (typeof saved[k] === 'number' && Number.isFinite(saved[k]) && (saved[k] as number) >= 0 ? saved[k] as number : null);
    const [meeting, file, generation, started, phaseStarted] = ['meeting', 'file', 'generation', 'started_at', 'phase_started_at'].map(text);
    const [done, total] = ['done', 'total'].map(count);
    const phase = PHASES.find((p) => p === saved['phase']);
    const pid = saved['pid'];
    if (!meeting || !file || !generation || !started || !phaseStarted || done === null || total === null || !phase) return null;
    if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0 || pid === process.pid) return null;
    const holder = await readLock(path.join(routines, 'transcription.lock'));
    if (!holder || holder.incomplete || holder.pid !== pid || !processAlive(pid)) return null;
    const entry = (await this.queue.readQueue()).meetings.find((m) => m.id === meeting)?.files.find((f) => f.name === file);
    const r = entry?.recording;
    if (r?.status !== 'running' || r.generation !== generation || r.owner?.pid !== pid) return null;
    const part = count('phase_part');
    return {
      meeting, file, done, total, started_at: started, phase, phase_started_at: phaseStarted,
      ...(phase === 'speakers' && part !== null && part <= 1 ? { phase_part: part } : {}), elsewhere: true,
    };
  }

  /** Waits for the running job's progress file writes so far; for tests. */
  async progressSaved(): Promise<void> {
    await active?.saving?.chain;
  }

  /**
   * Starts the next transcription, if one waits and none runs. Returns at once: the job runs in the background.
   * Also puts back recordings left running by a dashboard that is gone. Safe to call often.
   */
  async tick(): Promise<void> {
    ticking++;
    try { await this.next(); } finally { ticking--; }
  }

  private async next(): Promise<void> {
    // The engine is busy (a live transcript during a meeting, a speed test), or a recording is about to take it:
    // waiting costs nothing, claiming would.
    if (active || heldForLive > 0 || TranscriptionEngine.isBusy()) return;
    // A recording asking for the engine waits for checks under way, and a check that finds one asked gives its
    // recording back: a claim never slips in between.
    claiming++;
    let job: Job | null = null;
    try {
      await this.recover().catch((err: Error) => console.error(`[transcription] Recovery: ${err.message}`));
      const settings = await this.models.readSettings();
      const routines = await this.queue.routinesFolder();
      const held = await tryLock(path.join(routines, 'transcription.lock'));
      if (typeof held === 'string') return;
      try {
        const speakers = settings.speakers === true && Boolean(await this.models.installedPath(SPEAKER_MODEL.id).catch(() => null));
        // The queue first: a meeting waiting for its digest matters more than a reviewed one transcribed again.
        job = await this.claim(settings.model, settings.language, speakers, held) ?? await this.claimFolder(held);
        if (job && heldForLive > 0) {
          await this.giveBack(job).catch((err: Error) => {
            // Not given back: recovery puts it back later; meanwhile it waits a while, so nothing loops on it.
            if (job!.folder) setAside.set(path.join(job!.folder.dir, job!.file), Date.now() + SET_ASIDE_MS);
            console.error(`[transcription] ${job!.meeting}/${job!.file}: ${err.message}`);
          });
          if (job.folder) endTranscriptionJob(job.generation);
          if (pendingClaim?.generation === job.generation) pendingClaim = null;
          job = null;
        }
      } finally {
        if (!job) await unlock(held);
      }
      if (!job) return;
      active = job;
      if (pendingClaim?.generation === job.generation) {
        if (pendingClaim.stopped) job.abort.abort();
        pendingClaim = null;
      }
      // Other dashboards see the job from its first step on, however long that step lasts.
      this.saveProgress(job, true);
    } finally {
      claiming--;
    }
    meetingTranscriptionEvents.emit('change');
    const claimed = job;
    // The job runs on its own: whatever happens in it is caught here, and it always gives back its lock.
    void (async () => {
      // A job that failed outside the transcription, or whose result could not be saved, is not followed at once:
      // recovery would hand the same recording back straight away, again and again.
      let ended = false;
      try {
        await this.run(claimed, claimed.model, claimed.language);
        ended = true;
      } catch (err) {
        console.error(`[transcription] ${claimed.meeting}/${claimed.file}: ${(err as Error).message}`);
      } finally {
        if (active === claimed) active = null;
        if (claimed.folder) endTranscriptionJob(claimed.generation);
        // Counted as busy until the next start is under way, so the queue never looks idle in between.
        ticking++;
        try {
          await this.endProgressFile(claimed);
          await unlock(claimed.lock).catch(() => {});
          meetingTranscriptionEvents.emit('change');
        } finally {
          // The next recording starts now, not at the next routine check. One that found the engine busy waits for it
          // to come free, unless that already happened while it was ending (the signal then found this job active).
          if (ended && !claimed.unsaved && (!claimed.engineBusy || frees !== claimed.frees)) this.kick();
          ticking--;
        }
      }
    })();
  }

  /** Moves `job` to `phase`: a new step is shown at once, here and in the other dashboards; a step's part, at most every so often. */
  private phase(job: Job, phase: TranscriptionPhase, part?: number): void {
    if (job.progress.phase !== phase) {
      const { phase_part: _part, ...rest } = job.progress;
      job.progress = { ...rest, phase, phase_started_at: new Date().toISOString(), ...(part === undefined ? {} : { phase_part: part }) };
      meetingTranscriptionEvents.emit('change');
      this.saveProgress(job, true);
      return;
    }
    if (part === undefined) return;
    job.progress = { ...job.progress, phase_part: part };
    this.saveProgress(job);
  }

  /**
   * Writes `job`'s progress for the other dashboards, atomically and in order: at once when `now`, else at most every
   * `progressFileMs`, the last state always written in the end. Best effort: a write that fails only costs the others
   * the percent.
   */
  private saveProgress(job: Job, now = false): void {
    const saving = job.saving ??= { at: 0, chain: Promise.resolve(), ended: false };
    if (saving.ended) return;
    if (saving.timer) {
      if (!now) return;
      clearTimeout(saving.timer);
      saving.timer = undefined;
    }
    const write = () => {
      saving.timer = undefined;
      if (saving.ended) return;
      saving.at = Date.now();
      const body = JSON.stringify({ ...job.progress, generation: job.generation, pid: process.pid });
      saving.chain = saving.chain.then(() => atomicWrite(path.join(path.dirname(job.lock.file), PROGRESS_FILE), body)).catch(() => {});
    };
    const wait = now ? 0 : saving.at + transcriptionTimings.progressFileMs - Date.now();
    if (wait <= 0) write();
    else { saving.timer = setTimeout(write, wait); saving.timer.unref?.(); }
  }

  /** The job ended: its progress file goes, after any write still under way, while the job still holds the lock. */
  private async endProgressFile(job: Job): Promise<void> {
    const saving = job.saving ??= { at: 0, chain: Promise.resolve(), ended: false };
    saving.ended = true;
    if (saving.timer) clearTimeout(saving.timer);
    await saving.chain;
    await fsp.rm(path.join(path.dirname(job.lock.file), PROGRESS_FILE), { force: true }).catch(() => {});
  }

  /** Starts the next job without waiting; a failure is logged, never thrown at nobody. */
  private kick(): void {
    this.tick().catch((err: Error) => console.error(`[transcription] ${err.message}`));
  }

  /** Stops `job` for a recording that needs the engine: its recording goes back in line, as it was before it started. */
  async yieldTo(job: Job): Promise<void> {
    if (job.folder) {
      // Stopped either way: a give-back that could not be saved is tried again when the job ends, never turned into a failure.
      job.yielded = true;
      try { await this.giveBack(job); } finally { if (active === job) job.abort.abort(); }
      return;
    }
    await this.giveBack(job);
    if (active === job) job.abort.abort();
  }

  /** Puts `job`'s recording back in line, in its own workspace, if it is still this job's. */
  private async giveBack(job: Job): Promise<void> {
    if (job.folder) { await giveBackTranscription(job.workspace, job.meeting, job); return; }
    await withWorkspacePath(job.workspace, () => this.change(job.meeting, job.file, (r) => {
      // Already done, stopped or taken by another job: nothing to give back.
      if (r.status !== 'running' || r.generation !== job.generation || r.owner?.token !== job.token) return r;
      return backInLine(r);
    }));
  }

  /**
   * "Transcribe next" (`first: true`) or "Move back" (`first: false`) for a queued meeting; with `now: true`, also
   * "Transcribe now": the transcription running now is given back the way a live transcript takes the engine. Its
   * generation is revoked under the queue lock, so nothing it finds is published, and its recording goes back to
   * `pending`, in line right after the chosen meeting, which then starts. It starts again from the beginning.
   *
   * `generation` is required with `now`: the running transcription the page showed (a queued recording, or a Transcribe
   * again running here, from `progress()`). When it is not the one running now, nothing is stopped (409). When the
   * chosen meeting could not start (its model is not downloaded, its result set aside), it is put first but the running
   * job goes on (409 with the reason). Two dashboards asking at once are safe: the second finds the chosen meeting
   * running, or the job it saw already stopped, and changes nothing.
   */
  async prioritize(meetingId: string, input: unknown): Promise<QueuedMeeting> {
    const body = (input && typeof input === 'object' && !Array.isArray(input) ? input : {}) as Record<string, unknown>;
    if (typeof body['first'] !== 'boolean') throw httpError(400, 'first must be true or false');
    if (body['now'] !== undefined && typeof body['now'] !== 'boolean') throw httpError(400, 'now must be true or false');
    if (body['generation'] !== undefined && typeof body['generation'] !== 'string') throw httpError(400, 'generation must be the running transcription\'s generation');
    const first = body['first'];
    const now = body['now'] === true;
    const seen = body['generation'] as string | undefined;
    if (now && !first) throw httpError(400, 'Transcribe now also puts the meeting first: send first: true');
    if (body['now'] === true && typeof body['generation'] !== 'string') throw httpError(409, 'Say which transcription to stop: send the generation of the one the page shows');
    // A check already choosing a recording either starts it or gives it back: wait for it to say which, as a live
    // transcript does, so the job to stop is the one that really runs.
    if (now) await claimsSettled(Date.now() + YIELD_WAIT_MS);
    const settings = now ? await this.models.readSettings() : null;
    const revoked: string[] = [];
    let yielding: Job | null = null;
    let started = false;
    const meeting = await this.queue.withQueue(async () => {
      const reserved = await this.queue.reserved();
      if (reserved.includes(meetingId)) throw httpError(409, 'A digest is being made from this meeting; try again in a moment');
      const m = await this.queue.loadMeeting(meetingId);
      if (!first) {
        // Moving back a meeting that is not first (any more) changes nothing: asking twice is safe.
        if (m.transcribe_first_at) {
          const { transcribe_first_at: _gone, ...rest } = m;
          await this.queue.saveMeeting(rest);
        }
        return this.queue.loadMeeting(meetingId);
      }
      started = m.files.some((f) => f.recording?.status === 'running');
      const waits = m.status === 'queued' && !m.held && m.files.some((f) => f.recording?.status === 'pending');
      // Already started, by a request from another dashboard: nothing more to do.
      if (!waits && now && started) return m;
      if (!waits) throw httpError(409, 'This meeting has no recording waiting for transcription');
      const at = new Date();
      let folderJob: Job | null = null;
      if (now && !started) {
        // Only the job the page showed is ever stopped: a queued recording (any dashboard), or the Transcribe again of
        // a reviewed meeting running here. One that ended, or another that started since, is never stopped unseen.
        const running = (await this.queue.readQueue()).meetings.filter((q) => q.id !== m.id && !reserved.includes(q.id))
          .flatMap((q) => q.files.filter((f) => f.recording?.status === 'running' && f.recording.generation === seen).map((f) => ({ q, f })));
        const local = active;
        folderJob = local?.folder && local.workspace === new WorkspaceService().getWorkspacePath() && local.generation === seen ? local : null;
        if (!running.length && !folderJob) throw httpError(409, 'The transcription changed meanwhile; look again');
        // The chosen meeting must be able to start: otherwise the running job would lose its work for nothing. It is
        // still put first, so it is next once it can run, and the running job goes on.
        const cannot = await this.cannotStart(m, settings!.model);
        if (cannot) {
          await this.queue.saveMeeting({ ...m, transcribe_first_at: at.toISOString() });
          throw httpError(409, `${cannot} It is next in line; the running transcription goes on.`);
        }
        for (const { q, f } of running) {
          revoked.push(seen!);
          f.recording = backInLine(f.recording!);
          // Right after the chosen meeting: just before it in time, so after it and before every earlier choice.
          q.transcribe_first_at = new Date(at.getTime() - 1).toISOString();
          await this.queue.saveMeeting(q);
        }
      }
      await this.queue.saveMeeting({ ...m, transcribe_first_at: at.toISOString() });
      yielding = folderJob;
      return this.queue.loadMeeting(meetingId);
    });
    if (!now || started) return meeting;
    const job = active;
    if (job && !job.folder && revoked.includes(job.generation)) {
      // Its result is dropped when it ends; the next job then starts with the chosen meeting.
      job.abort.abort();
    } else if (yielding && active === yielding) {
      // A Transcribe again of a reviewed meeting runs here: it goes back in line after the queue, as for a recording.
      await this.yieldTo(yielding);
    } else {
      // Nothing runs here: the chosen meeting starts now, or when the job running in another dashboard sees it was
      // given back (within its owner check) and ends.
      this.kick();
    }
    return meeting;
  }

  /**
   * Why no recording of `m` could be taken by the claim now, or null when one can: it waits, is not set aside, the
   * model it is fixed to (or the one chosen in Settings) runs and is downloaded here, and its file is readable with the
   * hash it was added with, as `claim` checks it.
   */
  private async cannotStart(m: QueuedMeeting, chosen: string): Promise<string | null> {
    const folder = await this.queue.meetingFolder(m.id).catch(() => null);
    if (!folder) return 'Its folder cannot be read.';
    let reason = 'Its model is not downloaded.';
    for (const f of m.files.filter((x) => x.recording?.status === 'pending')) {
      if ((setAside.get(path.join(folder, f.name)) ?? 0) > Date.now()) { reason = 'Its last result could not be saved; it waits a few minutes before it is tried again.'; continue; }
      if (!await this.models.installedPath(await runnableModel(f.recording!.target?.model ?? chosen))) {
        reason = (await untestedGpu(f.recording!.target?.model ?? chosen, this.isInstalled)) ?? reason;
        continue;
      }
      // The file checks the claim makes too, so a recording that would fail at once never costs the running job its
      // work. Hashed under the lock like the claim does, and only until one recording passes.
      const problem = await recordingProblem(folder, f);
      if (!problem) return null;
      reason = problem;
    }
    return reason;
  }

  /** Stops a recording's transcription: it is never published, and the recording waits for "Try again". */
  async stop(meetingId: string, file: string, generation?: string): Promise<QueuedMeeting> {
    const meeting = await this.change(meetingId, file, (r) => {
      if (r.status !== 'running' && r.status !== 'pending') throw httpError(409, 'This recording is not being transcribed');
      // The page saw another job: never stop one it did not see.
      if (generation && r.generation !== generation) throw httpError(409, 'The transcription changed meanwhile; look again');
      const { owner: _owner, generation: _generation, ...rest } = r;
      return { ...rest, status: 'stopped' };
    });
    if (active && active.meeting === meetingId && active.file === file) active.abort.abort();
    return meeting;
  }

  /**
   * Puts a stopped, failed or partial recording back in line for transcription, with `model` or else the model
   * chosen in Settings now; its spoken language stays. Also takes a recording that waits for a model that is not
   * downloaded.
   */
  async retry(meetingId: string, file: string, model?: string): Promise<QueuedMeeting> {
    let dropped: string | undefined;
    const settings = await this.models.readSettings();
    // "Use <model>" names the model it showed; another dashboard may have changed Settings meanwhile.
    if (model !== undefined && !CATALOG.some((m) => m.id === model)) throw httpError(400, 'Not a transcription model');
    const use = await runnableModel(model ?? settings.model);
    if (model !== undefined && use !== model) throw httpError(409, 'That GPU model is not verified here: run its speed test first');
    if (!await this.models.installedPath(use)) {
      throw httpError(409, (await untestedGpu(model ?? settings.model, this.isInstalled)) ?? (model ? 'That model is not downloaded' : 'The model chosen in Settings > Transcription is not downloaded yet: download it there first'));
    }
    const speakers = settings.speakers === true && Boolean(await this.models.installedPath(SPEAKER_MODEL.id).catch(() => null));
    const meeting = await this.change(meetingId, file, async (r, m) => {
      // Waiting for the model it really runs as, the way the worker and the page tell it (a GPU model not verified
      // here runs as its CPU counterpart): the very recording the page offered "Use <model>" for.
      const waitsForModel = r.status === 'pending' && Boolean(r.target) && !await this.models.installedPath(await runnableModel(r.target!.model));
      if (!['stopped', 'failed', 'partial'].includes(r.status) && !waitsForModel) throw httpError(409, 'Only a stopped, failed or partial transcription can be tried again');
      // A partial transcript gives way to the new one, so a digest never gets both.
      if (r.transcript) { dropped = r.transcript; m.files = m.files.filter((f) => f.name !== r.transcript); }
      const target = r.target ? { ...r.target, model: use, speakers } : undefined;
      return nextRecording(r, { status: 'pending', ...(target ? { target } : {}) });
    });
    if (dropped) {
      const file = await fileInside(await this.queue.meetingFolder(meetingId), dropped).catch(() => null);
      if (file) await fsp.rm(file, { force: true }).catch(() => {});
    }
    this.kick();
    return meeting;
  }

  /** Ends this dashboard's job for a meeting that was removed from the queue. */
  forget(meetingId: string): void {
    if (active?.meeting === meetingId) active.abort.abort();
  }

  /** Uses a partial transcript as it is: the meeting can then go into a digest. The recording is kept. */
  async accept(meetingId: string, file: string): Promise<QueuedMeeting> {
    return this.change(meetingId, file, (r, m, drop) => {
      if (r.status !== 'partial' || !r.transcript) throw httpError(409, 'Only a partial transcript can be used as it is');
      // One transcript is chosen; the live draft, if any, goes with this choice.
      if (r.draft) { drop.push(r.draft.transcript); m.files = m.files.filter((f) => f.name !== r.draft!.transcript); }
      return withoutDraft({ ...r, accepted: true });
    });
  }

  /**
   * Uses the live transcript (the draft) instead of waiting for the accurate one: it becomes the transcript, and the
   * meeting can go into a digest. Not while the accurate one is being made; `draftSha256` must be the draft the page
   * showed. The draft's file and the recording are checked against their hashes first.
   */
  async useLive(meetingId: string, file: string, draftSha256: string): Promise<QueuedMeeting> {
    return this.change(meetingId, file, async (r, m, drop) => {
      const draft = r.draft;
      if (!draft) throw httpError(409, 'This recording has no live transcript to use');
      if (draft.transcript_sha256 !== draftSha256) throw httpError(409, 'The live transcript changed meanwhile; look again');
      if (r.status === 'running') throw httpError(409, 'The accurate transcript is being made; stop it first');
      const folder = await this.queue.meetingFolder(meetingId);
      const entry = m.files.find((f) => f.name === file)!;
      const draftHash = await fileInside(folder, draft.transcript).then(hashFile).then((h) => h.sha256, () => null);
      const sourceHash = await fileInside(folder, entry.name).then(hashFile).then((h) => h.sha256, () => null);
      if (draftHash !== draft.transcript_sha256) throw httpError(409, 'The live transcript was changed or removed on disk, so it is not used.');
      if (sourceHash !== entry.sha256) throw httpError(409, 'The recording changed since the live transcript was made: remove the meeting and add it again.');
      // A partial transcript made meanwhile gives way to the chosen one.
      if (r.transcript && r.transcript !== draft.transcript) { drop.push(r.transcript); m.files = m.files.filter((f) => f.name !== r.transcript); }
      return {
        status: 'done', model: draft.model, language: draft.language, transcript: draft.transcript, transcript_sha256: draft.transcript_sha256,
        seconds: draft.seconds, accepted_live: true, ...(r.target ? { target: r.target } : {}),
      };
    });
  }

  /**
   * Names the speakers of a recording's transcript: `{ "Speaker 2": { name, ref } }`, null to take a name back. Only for
   * the transcript the page showed, and only labels that transcript has.
   */
  async nameSpeakers(meetingId: string, file: string, input: unknown, suggestion?: { label: string; ref: string; model_sha256: string }): Promise<QueuedMeeting> {
    const body = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
    const asked = (body['names'] && typeof body['names'] === 'object' && !Array.isArray(body['names']) ? body['names'] : {}) as Record<string, unknown>;
    return this.change(meetingId, file, async (r) => {
      if (!r.transcript || !r.transcript_sha256 || (r.status !== 'done' && r.status !== 'partial')) throw httpError(409, 'This recording has no transcript to name speakers in');
      if (body['transcript_sha256'] !== r.transcript_sha256) throw httpError(409, 'The transcript changed meanwhile; look again');
      // "Use" on a suggestion: it must still be open, for that person, made with that speaker model.
      if (suggestion && !(r.speaker_suggestions?.model_sha256 === suggestion.model_sha256 && suggestionsFor(r).some((i) => i.label === suggestion.label && i.ref === suggestion.ref))) {
        throw httpError(409, 'This suggestion is no longer there; look again');
      }
      // Its own labels and any a line was moved to: a new speaker made by moving a line can be named too.
      const labels = labelsWithMoves(await fsp.readFile(await fileInside(await this.queue.meetingFolder(meetingId), r.transcript), 'utf-8'), movesFor(r));
      const names = new Map(namesFor(r).map((n) => [n.label, n] as const));
      for (const [label, value] of Object.entries(asked)) {
        if (!SPEAKER_LABEL.test(label) || !labels.has(label)) throw httpError(400, `This transcript has no ${label}`);
        if (value === null) { names.delete(label); continue; }
        const [named] = parseSpeakerNames([{ ...(value && typeof value === 'object' ? value : {}), label }]);
        if (!named) throw httpError(400, `Invalid name for ${label}`);
        names.set(label, named);
      }
      if (names.size > MAX_SPEAKER_NAMES) throw httpError(400, `At most ${MAX_SPEAKER_NAMES} speakers can be named in one transcript`);
      const { speaker_names: _old, ...rest } = r;
      return names.size ? { ...rest, speaker_names: { transcript_sha256: r.transcript_sha256, names: [...names.values()] } } : rest;
    });
  }

  /**
   * Moves one line of a recording's transcript to another speaker (`to`: a label, or `new`), or back to its own label,
   * which takes the move back. Only for the transcript the page showed, and only for the line as the page saw it (its
   * place, start and words). The transcript file is never changed. Returns the labels involved, for the voices.
   */
  async moveLine(meetingId: string, file: string, input: unknown): Promise<{ meeting: QueuedMeeting; from: string; to: string; index: number; left: boolean; transcript_sha256: string }> {
    const body = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
    const request = parseLineMoveRequest(body);
    if (typeof request === 'string') throw httpError(400, request);
    let moved: { from: string; to: string; index: number; left: boolean; transcript_sha256: string } | null = null;
    const meeting = await this.change(meetingId, file, async (r) => {
      if (!r.transcript || !r.transcript_sha256 || (r.status !== 'done' && r.status !== 'partial')) throw httpError(409, 'This recording has no transcript to move lines in');
      if (body['transcript_sha256'] !== r.transcript_sha256) throw httpError(409, 'The transcript changed meanwhile; look again');
      const text = await fsp.readFile(await fileInside(await this.queue.meetingFolder(meetingId), r.transcript));
      // The bytes on disk must still be the transcript the moves are bound to.
      if (createHash('sha256').update(text).digest('hex') !== r.transcript_sha256) throw httpError(409, 'The transcript changed on disk; look again');
      const result = withLineMove(text.toString('utf-8'), movesFor(r), request);
      if ('stale' in result) throw httpError(409, result.stale);
      if ('invalid' in result) throw httpError(400, result.invalid);
      // The line just left its own label (not a move back, nor on to a third speaker): its old voice samples are checked.
      const left = !movesFor(r).some((m) => m.index === request.part.index) && result.moves.some((m) => m.index === request.part.index);
      moved = { from: result.from, to: result.to, index: request.part.index, left, transcript_sha256: r.transcript_sha256 };
      const markdown = text.toString('utf-8');
      // A label that only a move made goes with its last line, and its name with it: never left for a later new speaker.
      const names = namesAfterMove(namesFor(r), markdown, movesFor(r), result.moves);
      const { speaker_moves: _old, speaker_names: _names, ...rest } = r;
      const effects = moveEffects(voicesFor(r), markdown, result.moves);
      return {
        ...rest,
        ...(names.length ? { speaker_names: { transcript_sha256: r.transcript_sha256, names } } : {}),
        ...(result.moves.length ? { speaker_moves: { transcript_sha256: r.transcript_sha256, moves: result.moves, ...(effects.silent.length ? { silent: effects.silent } : {}), ...(effects.touched.length ? { touched: effects.touched } : {}) } } : {}),
      };
    });
    return { meeting, ...moved! };
  }

  /** "Not them": hides one suggestion for this recording. Nothing about the voice is kept or learned from it. */
  async dismissSuggestion(meetingId: string, file: string, transcriptSha256: unknown, label: unknown): Promise<QueuedMeeting> {
    return this.change(meetingId, file, (r) => {
      if (!r.transcript_sha256 || transcriptSha256 !== r.transcript_sha256) throw httpError(409, 'The transcript changed meanwhile; look again');
      const s = r.speaker_suggestions;
      if (!s || s.transcript_sha256 !== r.transcript_sha256 || !s.items.some((i) => i.label === label)) throw httpError(409, 'This suggestion is no longer there; look again');
      const items = s.items.filter((i) => i.label !== label);
      const { speaker_suggestions: _old, ...rest } = r;
      return items.length ? { ...rest, speaker_suggestions: { ...s, items } } : rest;
    });
  }

  /** Changes one recording's state under the queue lock; never one held by a digest being made. */
  private async change(
    meetingId: string, file: string,
    next: (r: RecordingState, meeting: QueuedMeeting, drop: string[]) => RecordingState | Promise<RecordingState>,
  ): Promise<QueuedMeeting> {
    return this.queue.withQueue(async () => {
      if ((await this.queue.reserved()).includes(meetingId)) throw httpError(409, 'A digest is being made from this meeting; try again in a moment');
      const meeting = await this.queue.loadMeeting(meetingId);
      const entry = meeting.files.find((f) => f.name === file);
      if (!entry?.recording) throw httpError(404, `No recording ${file} in this meeting`);
      const drop: string[] = [];
      entry.recording = await next(entry.recording, meeting, drop);
      await this.queue.saveMeeting(meeting);
      // Files no longer chosen go only once the manifest that leaves them out is saved, and only if still unnamed;
      // a failure here leaves them to recovery, never undoes the choice.
      await this.removeUnnamed(meetingId, drop).catch(() => {});
      return this.queue.loadMeeting(meetingId);
    });
  }

  /**
   * Recordings left running by a dashboard that is gone go back to pending. Files a dashboard wrote but never
   * recorded in the manifest (a transcript, before a crash) are removed, and so are work files whose job is over:
   * each is named after its job and the dashboard that runs it, which keeps it while that dashboard lives.
   */
  private async recover(): Promise<void> {
    await recoverTranscriptions(new WorkspaceService().getWorkspacePath())
      .catch((err: Error) => console.error(`[transcription] Recovery of meeting folders: ${err.message}`));
    await this.queue.withQueue(async () => {
      const reserved = await this.queue.reserved().catch(() => null);
      if (reserved === null) return; // a damaged batch: change nothing until it is resolved
      for (const meeting of (await this.queue.readQueue()).meetings) {
        if (reserved.includes(meeting.id)) continue;
        // One meeting that cannot be recovered (a link where a folder belongs) never holds up the others.
        await this.recoverMeeting(meeting).catch((err: Error) => console.error(`[transcription] ${meeting.id}: ${err.message}`));
      }
    });
  }

  private async recoverMeeting(meeting: QueuedMeeting): Promise<void> {
    let changed = false;
    for (const f of meeting.files) {
      const r = f.recording;
      if (r?.status !== 'running') continue;
      const ours = r.owner?.pid === process.pid;
      const owned = ours ? active?.generation === r.generation : r.owner && processAlive(r.owner.pid);
      if (owned) continue;
      f.recording = nextRecording(r, { status: 'pending' });
      changed = true;
    }
    if (changed) await this.queue.saveMeeting(meeting);
    const folder = await this.queue.meetingFolder(meeting.id);
    await this.queue.dropUnrecorded(meeting, folder);
    // A live transcript of a recording that is no longer being made (published, discarded, or never finished).
    for (const name of await fsp.readdir(folder).catch(() => [] as string[])) {
      const m = /^\.live-transcript-(.+)\.jsonl$/.exec(name);
      if (m && m[1] !== meeting.live?.generation) await fsp.rm(path.join(folder, name), { force: true });
    }
    const work = await workFolder(folder, false);
    for (const name of work ? await fsp.readdir(work) : []) {
      const m = /^([0-9a-f-]{36})-(\d+)\.wav$/.exec(name);
      const pid = m ? Number(m[2]) : 0;
      const running = pid === process.pid ? active?.generation === m![1] : pid > 0 && processAlive(pid);
      if (!running) await fsp.rm(path.join(work!, name), { force: true });
    }
  }

  /** Picks the next waiting recording (see `inTranscriptionOrder`) and marks it running for this job, under the queue lock. */
  private async claim(model: string, language: string, speakers: boolean, lock: HeldLock): Promise<Job | null> {
    return this.queue.withQueue(async () => {
      const reserved = await this.queue.reserved();
      for (const meeting of inTranscriptionOrder((await this.queue.readQueue()).meetings)) {
        if (meeting.status !== 'queued' || meeting.held || reserved.includes(meeting.id)) continue;
        const folder = await this.queue.meetingFolder(meeting.id).catch(() => null);
        if (!folder) continue;
        // A recording that cannot be read fails on its own; the queue goes on with the next one.
        let entry: QueuedMeeting['files'][number] | undefined;
        let use: { model: string; language: string; changes: LanguageChange[] } = { model, language, changes: [] };
        let wantSpeakers = speakers;
        // Keyed by the meeting's folder, so the same meeting id in another workspace is another recording.
        for (const candidate of meeting.files.filter((f) => f.recording?.status === 'pending' && (setAside.get(path.join(folder, f.name)) ?? 0) <= Date.now())) {
          // Its own target, fixed when it was finished; a model that is not downloaded keeps it waiting, and the others go on.
          const target = candidate.recording?.target ?? { model, language };
          // A GPU model that is not verified here (never tested, failed since, or another computer) runs as its CPU
          // counterpart: it is never retried as it was, and a copied workspace still gets transcribed.
          const wanted = { ...target, model: await runnableModel(target.model) };
          if (!await this.models.installedPath(wanted.model)) continue;
          use = { model: wanted.model, ...languagesFor(wanted.model, wanted.language, wanted.changes) };
          wantSpeakers = candidate.recording?.target ? candidate.recording.target.speakers === true : speakers;
          const problem = await recordingProblem(folder, candidate);
          if (!problem) { entry = candidate; break; }
          candidate.recording = nextRecording(candidate.recording, { status: 'failed', error: problem });
          await this.queue.saveMeeting(meeting);
        }
        if (!entry) continue;
        const generation = randomUUID();
        const token = randomUUID();
        entry.recording = nextRecording(entry.recording, { status: 'running', generation, owner: { pid: process.pid, token }, started_at: new Date().toISOString(), model: use.model, language: use.language });
        await this.queue.saveMeeting(meeting);
        return {
          meeting: meeting.id, file: entry.name, generation, token, abort: new AbortController(), lock, model: use.model, language: use.language, changes: use.changes, speakers: wantSpeakers, frees,
          workspace: new WorkspaceService().getWorkspacePath(),
          progress: startProgress(meeting.id, entry.name),
        };
      }
      return null;
    });
  }

  /**
   * Picks the oldest Transcribe again that waits in a meeting's folder and marks it running for this job. Its model
   * was chosen when it was asked for; one that is not downloaded (any more) fails at once, so the next can go.
   */
  private async claimFolder(lock: HeldLock): Promise<Job | null> {
    const ws = new WorkspaceService().getWorkspacePath();
    for (const w of await waitingTranscriptions(ws)) {
      // One whose result could not be saved waits a while, so the others go first.
      if ((setAside.get(path.join(w.dir, w.request.file)) ?? 0) > Date.now()) continue;
      // The very request listed: one stopped and asked for again meanwhile is not claimed on this one's behalf.
      const identity = requestIdentity(w.request);
      const onlySpeakers = w.request.only === 'speakers';
      // Find speakers again needs only the speaker model. Its request keeps the transcription model it names (for an
      // older dashboard, which knows no `only` and transcribes again in full): the claim leaves it as it is.
      const model = onlySpeakers ? SPEAKER_MODEL.id : await runnableModel(w.request.model);
      const recorded = onlySpeakers ? w.request.model : model;
      // What this job is prepared for: claimed only if the request on disk is still that (see claimTranscription).
      const expect = { only: w.request.only, base: w.request.base, model: w.request.model };
      const generation = randomUUID();
      const token = randomUUID();
      if (!await this.models.installedPath(model)) {
        if (await claimTranscription(ws, w.id, identity, { generation, token, model: recorded, language: w.request.language }, expect)) {
          try {
            if (onlySpeakers) await failTranscription(ws, w.id, { generation, token }, SPEAKERS_FAILURE_TEXT.speaker_model, 'speaker_model');
            else await failTranscription(ws, w.id, { generation, token }, (await untestedGpu(w.request.model, this.isInstalled)) ?? 'The model chosen for it is not downloaded: download it in Settings > Transcription, then try again.');
          } catch (err) {
            // Not saved: recovery puts it back later; meanwhile it waits a while, and the others go on.
            setAside.set(path.join(w.dir, w.request.file), Date.now() + SET_ASIDE_MS);
            console.error(`[transcription] ${w.id}/${w.request.file}: ${(err as Error).message}`);
          } finally { endTranscriptionJob(generation); }
        }
        continue;
      }
      const use = onlySpeakers ? { model, language: w.request.language, changes: [] as LanguageChange[] } : { model, ...languagesFor(model, w.request.language) };
      const claimed = await claimTranscription(ws, w.id, identity, { generation, token, model: onlySpeakers ? recorded : use.model, language: use.language }, expect);
      if (!claimed) continue;
      pendingClaim = { generation, stopped: false };
      if (claimed.only === 'speakers') {
        return {
          meeting: w.id, file: claimed.file, generation, token, abort: new AbortController(), lock, model: use.model, language: use.language, changes: [],
          // The claim names the base: the version asked on, or for a request that lost it, the one shown when claimed.
          speakers: true, frees, workspace: ws, only: { base: claimed.base! },
          folder: { dir: w.dir, audio: path.join(path.dirname(w.audio), claimed.file), transcript: claimed.transcript },
          progress: startProgress(w.id, claimed.file),
        };
      }
      // What runs is what was claimed: its recording, the transcript it replaces, whether speakers were asked for.
      const speakerModel = Boolean(await this.models.installedPath(SPEAKER_MODEL.id).catch(() => null));
      return {
        meeting: w.id, file: claimed.file, generation, token, abort: new AbortController(), lock, model: use.model, language: use.language, changes: use.changes,
        speakers: claimed.speakers && speakerModel, frees, workspace: ws,
        ...(claimed.speakers && !speakerModel ? { speakerNote: 'the speaker model is not downloaded' } : {}),
        folder: { dir: w.dir, audio: path.join(path.dirname(w.audio), claimed.file), transcript: claimed.transcript },
        progress: startProgress(w.id, claimed.file),
      };
    }
    return null;
  }

  /**
   * Stops a Transcribe again (or Find speakers again) of a reviewed meeting, or clears one that failed. Nothing it made
   * is kept. `request`: the request the page showed; another one is never stopped in its place.
   */
  async stopFolder(meetingId: string, request?: string): Promise<void> {
    // With `request`, only that very request (a stale one is refused before anything stops). The job is named by the
    // request taken away, read under the meeting's lock: a job claimed just before is still stopped, even when it is not
    // this dashboard's active job yet, and never one of the same id elsewhere, nor a job that started after.
    const ws = new WorkspaceService().getWorkspacePath();
    await cancelTranscription(ws, meetingId, request, (taken) => {
      if (taken.status !== 'running' || !taken.generation || taken.owner?.pid !== process.pid) return;
      if (active?.folder && active.generation === taken.generation) active.abort.abort();
      else if (pendingClaim?.generation === taken.generation) pendingClaim.stopped = true;
    });
  }

  /** How far the Transcribe again of this workspace's `meetingId` got, when this dashboard runs it. */
  folderProgress(meetingId: string): TranscriptionProgress | null {
    const job = active;
    return job?.folder && job.meeting === meetingId && job.workspace === new WorkspaceService().getWorkspacePath() ? { ...job.progress } : null;
  }

  /** Puts a Transcribe again in line and starts it when the engine is free. */
  async startFolder(): Promise<void> {
    this.kick();
  }

  /** Converts and transcribes outside the lock, then publishes or records the failure. */
  private async run(job: Job, model: string, language: string): Promise<void> {
    let wav: string | null = null;
    let converted = false;
    const segments: Segment[] = [];
    let seconds = 0;
    let error: Error | null = null;
    let notified = 0;
    /** The model that made it: the one asked for, or its CPU counterpart when the GPU failed. */
    let used = model;
    // Checked on its own clock, through conversion and model loading too: a Stop or a removal from another
    // dashboard ends the job even while it reports no progress.
    const owner = setInterval(() => {
      this.stillOurs(job).then((ours) => { if (!ours) job.abort.abort(); }, () => {});
    }, transcriptionTimings.ownerCheckMs);
    try {
      const folder = job.folder ? job.folder.dir : await this.queue.meetingFolder(job.meeting);
      const source = job.folder ? await fileInside(path.dirname(job.folder.audio), job.file) : await fileInside(folder, job.file);
      wav = source;
      if (path.extname(job.file).toLowerCase() !== '.wav') {
        converted = true;
        this.phase(job, 'converting');
        wav = path.join((await workFolder(folder, true))!, `${job.generation}-${process.pid}.wav`);
        await transcriptionConverter.toWav(source, wav, job.abort.signal);
      }
      const options: TranscribeOptions = {
        model, language, changes: job.changes, signal: job.abort.signal,
        onSegment: (s) => { segments.push(s); },
        // Speakers report how much of their work is done; transcribing starts once the model has loaded.
        onPhase: (phase, done, total) => {
          this.phase(job, phase, phase === 'speakers' && done !== undefined && total ? Math.min(1, done / total) : undefined);
          const now = Date.now();
          if (phase === 'speakers' && now - notified >= NOTIFY_MS) { notified = now; meetingTranscriptionEvents.emit('change'); }
        },
        onProgress: (done, total) => {
          if (job.progress.phase !== 'transcribing') this.phase(job, 'transcribing');
          job.progress = { ...job.progress, done, total };
          this.saveProgress(job);
          const now = Date.now();
          if (now - notified >= NOTIFY_MS) { notified = now; meetingTranscriptionEvents.emit('change'); }
        },
      };
      // Voices are compared with remembered people only when Recognize known voices is on and some are remembered. With
      // speakers on, the worker still compares the recording's voices with each other, locally, to join one person's parts.
      const identify = job.speakers && await this.voiceprints.enabled().catch(() => false) && (await this.voiceprints.known().catch(() => [])).length > 0;
      // How many people were expected (a count only): the queued meeting's participants, or a Transcribe again's record.
      const expected = job.speakers ? expectedSpeakers(job.folder ? await this.voiceprints.attendeesForFolder(job.meeting)
        : (await this.queue.loadMeeting(job.meeting).catch(() => null))?.participants ?? []) : undefined;
      if (job.only && job.folder) {
        await this.findSpeakersAgain(job, job.only.base, job.folder.transcript, wav, { ...options, ...(expected ? { expected } : {}) }, identify);
      } else {
        const attempt = async (with_: string) => {
          segments.length = 0;
          const run = { ...options, model: with_, ...(identify ? { identify: true } : {}), ...(expected ? { expected } : {}) };
          return job.speakers ? await this.engine.transcribeWithSpeakers(wav!, run) : { ...await this.engine.transcribe(wav!, run), speaker_note: null, voices: [] as RecordingVoice[] };
        };
        const gpu = CATALOG.find((c) => c.id === model)?.gpu;
        let result: Awaited<ReturnType<typeof attempt>>;
        try {
          result = await attempt(model);
          // Done, but not on the GPU (the engine fell back to the CPU by itself): a GPU failure like any other.
          if (gpu && !ranOnGpu({ backend: result.backend } as Parameters<typeof ranOnGpu>[0])) {
            throw Object.assign(new Error(`The GPU engine ran on ${result.backend ?? 'an unknown device'}, not the graphics chip`), { failure: 'gpu' });
          }
        } catch (err) {
          // The GPU model failed on the GPU itself (not a Stop, a busy engine or a recording it cannot read): it must
          // pass a new speed test before it is chosen again, and this recording is made once more, whole, on the CPU.
          const failure = (err as { failure?: string }).failure;
          if (!gpu || job.abort.signal.aborted || !failure || !GPU_FAILURES.includes(failure)) throw err;
          await forgetSpeed(model);
          // What the GPU heard is not kept: the CPU starts over, and the page shows it from the beginning.
          segments.length = 0;
          job.progress = { ...job.progress, done: 0, total: 0 };
          this.phase(job, 'loading');
          meetingTranscriptionEvents.emit('change');
          const cpu = CATALOG.find((c) => c.id === gpu.cpu)!;
          if (!await this.models.installedPath(cpu.id)) throw new Error(`The GPU engine failed (${(err as Error).message}). Download ${cpu.name} in Settings > Transcription to transcribe it on the CPU instead, then try again.`, { cause: err });
          if (job.abort.signal.aborted || !await this.stillOurs(job)) throw new Error('Cancelled.', { cause: err });
          console.error(`[transcription] ${job.meeting}/${job.file}: the GPU engine failed, transcribing on the CPU: ${(err as Error).message}`);
          job.engineNote = `Made with ${cpu.name} on the CPU: the GPU engine failed (${(err as Error).message.slice(0, 200)}).`;
          used = cpu.id;
          result = await attempt(used);
        }
        job.speakerNote = result.speaker_note ?? job.speakerNote;
        seconds = result.seconds;
        job.voices = result.voices ?? [];
        if (identify) {
          const expected = job.folder ? await this.voiceprints.expectedForFolder(job.meeting)
            : ((await this.queue.loadMeeting(job.meeting).catch(() => null))?.participants ?? []).map((p) => p.ref).filter((r): r is string => Boolean(r));
          const found = await this.voiceprints.suggest(job.voices, expected);
          if (found) job.suggestions = found;
        }
      }
    } catch (err) {
      error = err as Error;
    } finally {
      clearInterval(owner);
      // A work file that cannot be removed now is removed by a later recovery; the result still counts.
      if (converted && wav) await fsp.rm(wav, { force: true }).catch(() => {});
    }
    try {
      await this.publish(job, used, language, segments, seconds || job.progress.total, error);
    } catch (err) {
      // Left running on disk: recovery puts it back in line, and it waits a while so the others go first.
      job.unsaved = true;
      const folder = job.folder ? job.folder.dir : await this.queue.meetingFolder(job.meeting).catch(() => null);
      if (folder) setAside.set(path.join(folder, job.file), Date.now() + SET_ASIDE_MS);
      console.error(`[transcription] ${job.meeting}/${job.file}: ${(err as Error).message}`);
    }
  }

  /**
   * Find speakers again: only speaker detection on the recording, then the new labels on the lines of the base version's
   * transcript, whose words stay as they were. No voice clear enough is a failure: a version without labels helps no one.
   */
  private async findSpeakersAgain(job: Job, base: string, transcript: string, wav: string, options: TranscribeOptions, identify: boolean): Promise<void> {
    // Read as the version lists it (hash checked): a transcript changed on disk is never relabelled as if it were that text.
    const text = await readVersionFile(job.workspace, job.meeting, base, transcript).catch(() => null);
    if (text === null) throw speakersFailure('changed');
    // The very text to relabel must have been made from the recording to be analysed: a request recovered from an
    // older dashboard names its base only at claim, where it was never checked.
    const folder = await readFolder(job.workspace, job.meeting);
    const audio = folder.state === 'ok' ? folder.manifest.audio.find((a) => a.name === job.file) : undefined;
    if (!audio) throw speakersFailure('changed');
    const problem = speakersTextProblem(text, audio.sha256);
    if (problem) throw speakersFailure(problem.reason);
    const found = await this.engine.findSpeakers(wav, { ...(options.signal ? { signal: options.signal } : {}), ...(options.onPhase ? { onPhase: options.onPhase } : {}), ...(identify ? { identify: true } : {}), ...(options.expected ? { expected: options.expected } : {}) });
    const relabelled = relabelTranscript(text, found.turns);
    if (!relabelled) throw speakersFailure('not_this_recording');
    if (!relabelled.labels.length) throw speakersFailure('no_clear_voice');
    job.relabelled = relabelled.markdown;
    job.voices = voicesOfLabels(found.turns, relabelled.labels, found.heard);
    if (identify) {
      const found_ = await this.voiceprints.suggest(job.voices, await this.voiceprints.expectedForFolder(job.meeting));
      if (found_) job.suggestions = found_;
    }
  }

  /** False once the recording is no longer this job's: stopped or removed, possibly from another dashboard. */
  private async stillOurs(job: Job): Promise<boolean> {
    if (job.folder) return stillTranscribing(job.workspace, job.meeting, job);
    const meeting = await this.queue.loadMeeting(job.meeting).catch((err: { statusCode?: number }) => (err.statusCode === 404 ? null : undefined));
    if (meeting === undefined) return true; // unreadable for a moment: keep going, publish checks again
    const r = meeting?.files.find((f) => f.name === job.file)?.recording;
    return Boolean(r && r.status === 'running' && r.generation === job.generation && r.owner?.token === job.token);
  }

  /** Keeps the result only if the recording is still this job's; otherwise it is dropped. */
  private async publish(job: Job, model: string, language: string, segments: Segment[], seconds: number, error: Error | null): Promise<void> {
    if (job.folder) return this.publishFolder(job, model, language, segments, seconds, error);
    await this.queue.withQueue(async () => {
      if ((await this.queue.reserved()).includes(job.meeting)) return;
      const meeting = await this.queue.loadMeeting(job.meeting).catch(() => null);
      const entry = meeting?.files.find((f) => f.name === job.file);
      const r = entry?.recording;
      if (!meeting || !entry || r?.status !== 'running' || r.generation !== job.generation || r.owner?.token !== job.token) return;
      const folder = await this.queue.meetingFolder(job.meeting);
      if ((await fileInside(folder, entry.name).then(hashFile).catch(() => null))?.sha256 !== entry.sha256) {
        entry.recording = nextRecording(r, { status: 'failed', error: 'The recording changed or went missing while it was being transcribed.' });
        await this.queue.saveMeeting(meeting);
        return;
      }
      // The engine was busy with something else, such as a speed test: nothing went wrong with this recording.
      if (error && segments.length === 0 && (error as { engineBusy?: boolean }).engineBusy) {
        job.engineBusy = true;
        entry.recording = nextRecording(r, { status: 'pending' });
        await this.queue.saveMeeting(meeting);
        return;
      }
      if (error && segments.length === 0) {
        entry.recording = nextRecording(r, { status: 'failed', model, language, error: error.message });
        await this.queue.saveMeeting(meeting);
        return;
      }
      const complete = !error && !(!hasWords(segments.map((x) => x.text)) && seconds > EMPTY_AUDIO_SECONDS);
      const stem = entry.name.replace(/\.[^.]+$/, '') || 'recording';
      let name = `${stem}.transcript.md`;
      for (let n = 2; meeting.files.some((f) => f.name.toLowerCase() === name.toLowerCase())
        || await fsp.lstat(path.join(folder, name)).then(() => true, () => false); n++) name = `${stem}-${n}.transcript.md`;
      const content = Buffer.from(audioTranscriptMarkdown(entry.name, entry.sha256, model, language, seconds, segments, complete, job.changes, false, job.speakerNote ?? null, job.engineNote ?? null), 'utf-8');
      const target = path.join(folder, name);
      await atomicWrite(target, content);
      let replaced: string | null = null;
      try {
        const { sha256 } = await hashFile(target);
        meeting.files.push({ name, size: content.length, sha256 });
        const result = nextRecording(r, {
          status: complete ? 'done' : 'partial', model, language, transcript: name, transcript_sha256: sha256, seconds,
          ...(error ? { error: error.message } : !complete ? { error: noWords(model, segments.length) } : {}),
          // Times only, so the user can remember a voice later; the voice means themselves are not kept.
          ...(job.voices?.length ? { speaker_voices: { transcript_sha256: sha256, voices: VoiceprintService.stretches(job.voices) } } : {}),
          ...(job.suggestions?.items.length ? { speaker_suggestions: { transcript_sha256: sha256, ...job.suggestions } } : {}),
        });
        // A complete transcript is chosen over the live draft, in this same step. A partial one leaves both, for the
        // user to choose between.
        replaced = complete && result.draft ? result.draft.transcript : null;
        if (replaced) meeting.files = meeting.files.filter((f) => f.name !== replaced);
        entry.recording = replaced ? withoutDraft(result) : result;
        await this.queue.saveMeeting(meeting);
      } catch (err) {
        // Not recorded, so not kept; a crash right here leaves it to recovery, which removes unrecorded files.
        await fsp.rm(target, { force: true }).catch(() => {});
        throw err;
      }
      // Saved: from here on nothing may undo it. The old draft goes now, or with the next recovery.
      if (replaced) await this.removeUnnamed(job.meeting, [replaced]).catch(() => {});
    });
  }

  /**
   * A Transcribe again: only a complete transcript becomes the meeting's next version. A partial one, or none, is not
   * kept: the reviewed text is still there, and it can be tried again with another model.
   */
  private async publishFolder(job: Job, model: string, language: string, segments: Segment[], seconds: number, error: Error | null): Promise<void> {
    const ws = job.workspace;
    // Stopped for a recording, or the engine was taken: back in line. A give-back that cannot be saved is an error, so
    // the job is set aside and recovery puts it back later, never a failure the user sees.
    if (job.yielded || (error && segments.length === 0 && (error as { engineBusy?: boolean }).engineBusy)) {
      if (!job.yielded) job.engineBusy = true;
      await giveBackTranscription(ws, job.meeting, job);
      return;
    }
    if (job.only) {
      if (error || job.relabelled === undefined) {
        // Saved as a reason and its plain wording, never the engine's own message, which may name local paths.
        const reason = reasonOf(error);
        if (reason === 'failed' && error) console.error(`[transcription] ${job.meeting}/${job.file}: finding speakers: ${error.message}`);
        await failTranscription(ws, job.meeting, job, SPEAKERS_FAILURE_TEXT[reason], reason);
        return;
      }
      await publishTranscription(ws, job.meeting, job, {
        content: Buffer.from(job.relabelled, 'utf-8'), model, language, only: job.only,
        ...(job.voices?.length ? { speakers: { voices: VoiceprintService.stretches(job.voices), ...(job.suggestions?.items.length ? { suggestions: job.suggestions } : {}) } } : {}),
      });
      return;
    }
    const complete = !error && hasWords(segments.map((x) => x.text));
    if (!complete) {
      const why = error ? error.message : seconds > EMPTY_AUDIO_SECONDS ? noWords(model, segments.length) : 'No speech was found in the recording.';
      await failTranscription(ws, job.meeting, job, why);
      return;
    }
    // The recording's hash as the folder lists it: publishing checks the bytes still match, under the folder's lock.
    const folder = await readFolder(ws, job.meeting);
    const sha = folder.state === 'ok' ? folder.manifest.audio.find((a) => a.name === job.file)?.sha256 : undefined;
    // Unreadable for a moment: not saved, so the job is set aside and the transcription runs again later; never dropped.
    if (!sha) throw new Error('The meeting\'s folder could not be read to save the new version');
    const content = Buffer.from(audioTranscriptMarkdown(job.file, sha, model, language, seconds, segments, true, job.changes, false, job.speakerNote ?? null, job.engineNote ?? null), 'utf-8');
    await publishTranscription(ws, job.meeting, job, {
      content, model, language,
      ...(job.voices?.length ? { speakers: { voices: VoiceprintService.stretches(job.voices), ...(job.suggestions?.items.length ? { suggestions: job.suggestions } : {}) } } : {}),
    });
  }

  /** Removes files of a meeting that its manifest no longer names; call under the queue lock, after saving it. */
  private async removeUnnamed(meetingId: string, names: string[]): Promise<void> {
    if (names.length === 0) return;
    const meeting = await this.queue.loadMeeting(meetingId).catch(() => null);
    if (!meeting) return;
    const folder = await this.queue.meetingFolder(meetingId);
    for (const name of names) {
      if (meeting.files.some((f) => f.name === name)) continue;
      const file = await fileInside(folder, name).catch(() => null);
      if (file) await fsp.rm(file, { force: true }).catch(() => {});
    }
  }

  /** For tests: waits until no transcription runs in this process. */
  /** The claim waiting to become the active job, if any (for tests: a Stop never leaves one behind). */
  static pendingClaim(): { generation: string; stopped: boolean } | null {
    return pendingClaim ? { ...pendingClaim } : null;
  }

  static async settled(): Promise<void> {
    while (active || ticking) await new Promise((r) => setTimeout(r, 20));
    await new Promise((r) => setTimeout(r, 20));
  }
}

/** A Find speakers again failure with its reason (see SpeakersFailure). */
function speakersFailure(reason: SpeakersFailure): Error {
  return Object.assign(new Error(SPEAKERS_FAILURE_TEXT[reason]), { reason });
}

/** The reason of a Find speakers again failure: its own, the engine's known ones, else `failed`. */
function reasonOf(error: Error | null): SpeakersFailure {
  const own = (error as { reason?: SpeakersFailure } | null)?.reason;
  if (own) return own;
  if (error && /speaker model is not downloaded/.test(error.message)) return 'speaker_model';
  if (error && /too long for speaker detection/.test(error.message)) return 'too_long';
  return 'failed';
}

/**
 * The meeting's work folder for converted audio, `.transcribing`: a real folder, never a link. Made when `make`
 * is set; otherwise null when there is none.
 */
async function workFolder(folder: string, make: boolean): Promise<string | null> {
  const work = path.join(folder, '.transcribing');
  if (make) await fsp.mkdir(work).catch((err: NodeJS.ErrnoException) => { if (err.code !== 'EEXIST') throw err; });
  const st = await fsp.lstat(work).catch(() => null);
  if (!st) return null;
  if (!st.isDirectory() || st.isSymbolicLink()) throw new Error('The meeting\'s .transcribing folder is not a plain folder; remove it.');
  return work;
}


// The engine came free (a live transcript or a speed test ended): a waiting recording can start now.
engineEvents.on('free', () => {
  frees++;
  new MeetingTranscriptionService().tick().catch((err: Error) => console.error(`[transcription] ${err.message}`));
});

/**
 * A recording comes first: a meeting that starts while the transcription of an earlier one runs here gets its live
 * transcript. That transcription stops and goes back in line, keeping its live draft; it starts over from the
 * beginning once the recording's live transcript is done. A speed test, or another recording, is never stopped.
 */
setLiveRoomMaker(async () => {
  heldForLive++;
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    heldForLive--;
    // The live transcript did not take the engine after all: the queue goes on now.
    if (!TranscriptionEngine.isBusy()) new MeetingTranscriptionService().tick().catch((err: Error) => console.error(`[transcription] ${err.message}`));
  };
  // A check already choosing a recording either gives it back or makes it the running job: wait for it to say which.
  const deadline = Date.now() + YIELD_WAIT_MS;
  await claimsSettled(deadline);
  const job = active;
  if (job) {
    await new MeetingTranscriptionService().yieldTo(job).catch((err: Error) => console.error(`[transcription] ${job.meeting}/${job.file}: ${err.message}`));
    while (TranscriptionEngine.isBusy() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
  }
  return release;
});
