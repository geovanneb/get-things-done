import * as path from 'path';
import { promises as fsp } from 'fs';
import { modelsDir, parseTranscriptionSettings, voiceDays } from './transcriptionModels';
import { atomicWrite } from '../utils/atomicWrite';
import { workspaceEntry } from '../utils/files';

/**
 * Recordings kept for a limited time so voices can be remembered after review ("Keep each recording for 14 days so you
 * can listen and remember voices after review?", Settings > Transcription). Apart from Keep recordings, which keeps
 * them for good, and from an update's kept files.
 *
 * Decided per recording when a digest is made (meetingDigestService.ts): a recording whose transcript went into the
 * digest and that would otherwise leave with the queue goes into the digest with a deadline (`until`) and the moment
 * it was kept (`since`). Both travel with it: the digest's record (DigestRecording), then the meeting folder's
 * recordings (meeting.json `audio`), through versions, the trash and a restore.
 *
 * A recording kept like this is no longer usable (Listen, Remember voice, Transcribe again) once its deadline passed,
 * or once temporary keeping was stopped after it was kept (`voice_recordings_revoked_at`), even before its file is
 * removed. Its file is removed by voiceRecordings.ts, at start and then regularly, or at once with Remove now.
 */

export interface TemporaryAudio {
  /** When it stops being kept. */
  until: string;
  /** When it was kept: a stop of temporary keeping after this ends it. */
  since: string;
}

export interface Retention {
  /** Days a new recording is kept for voices now; 0 when it is not. */
  days: number;
  /** The last moment temporary keeping was stopped, or null. */
  revoked_at: string | null;
}

/** The clock the deadlines are read with. Tests set it; nothing else does. */
export const voiceClock = { now: (): Date => new Date() };

/** Limits for recordings kept for voices (tests change them). */
export const voiceRecordingLimits = {
  /** At most this many bytes of recordings are kept for voices at a time, across meetings. */
  maxBytes: 20 * 1024 ** 3,
  /** And new ones may take at most this share of the free disk space, so a small disk keeps room for everything else. */
  freeShare: 0.25,
  /**
   * And never when the disk would have less than this free afterwards: `spareShare` of the disk, but at least
   * `spareBytes` (a small disk still keeps room for the system) and at most `maxSpareBytes` (5% of a 2 TB disk would be
   * 100 GB, which would refuse a 100 MB recording on a disk with 50 GB free).
   */
  spareBytes: 2 * 1024 ** 3,
  spareShare: 0.05,
  maxSpareBytes: 10 * 1024 ** 3,
};

/** How the free and total space of a disk is read; tests set it, so they never depend on the computer's own disk. */
export const diskReader = {
  read: async (dir: string): Promise<{ free: number; total: number }> => {
    const d = await fsp.statfs(dir).catch(() => null);
    return d ? { free: d.bavail * d.bsize, total: d.blocks * d.bsize } : { free: 0, total: 0 };
  },
};

/**
 * Whether one more recording of `size` bytes may be kept for voices: within the total limit counting what is kept (or
 * still on disk) already (`used`), within a share of the free space, and leaving the spare free afterwards, counting
 * `copies` copies of it (the digest's and the meeting folder's).
 */
export function roomFor(size: number, disk: { used: number; free: number; total: number }, copies = 2): boolean {
  if (!Number.isFinite(size) || !Number.isFinite(disk.used)) return false;
  const spare = Math.max(voiceRecordingLimits.spareBytes, Math.min(disk.total * voiceRecordingLimits.spareShare, voiceRecordingLimits.maxSpareBytes));
  return disk.used + size <= voiceRecordingLimits.maxBytes
    && size * copies <= disk.free * voiceRecordingLimits.freeShare
    && disk.free - size * copies >= spare;
}

/** Free and total bytes of the disk holding `dir`; none free when it cannot be told. */
export async function diskOf(dir: string): Promise<{ free: number; total: number }> {
  return diskReader.read(dir).catch(() => ({ free: 0, total: 0 }));
}

const DAY_MS = 24 * 60 * 60 * 1000;

const MARKER = 'voice-recordings.json';

/**
 * The days a new recording is kept now, and the last time keeping was stopped: on this computer (its transcription
 * settings) or for this workspace (`.situation-board/voice-recordings.json`, written when it is stopped, so the stop
 * goes with a workspace synchronized to another computer). Settings that exist but cannot be read count as stopped
 * now: a recording kept for voices is never usable while that cannot be told. Missing settings are a computer where
 * nothing was chosen: nothing is kept there, and nothing is stopped by it.
 */
export async function readRetention(ws?: string): Promise<Retention> {
  const now = voiceClock.now().toISOString();
  let days = 0;
  let revoked: string | null = null;
  try {
    const raw = await fsp.readFile(path.join(modelsDir(), 'settings.json'), 'utf-8');
    const settings = parseTranscriptionSettings(JSON.parse(raw));
    days = voiceDays(settings);
    revoked = settings.voice_recordings_revoked_at;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') revoked = now;
  }
  const marked = ws ? await readMarker(ws).catch(() => now) : null;
  const later = [revoked, marked].filter((v): v is string => Boolean(v)).sort((a, b) => Date.parse(a) - Date.parse(b)).pop() ?? null;
  return { days, revoked_at: later };
}

/** When keeping was last stopped for this workspace, or null. An error when the record exists but cannot be read. */
async function readMarker(ws: string): Promise<string | null> {
  let raw: string;
  try {
    raw = await fsp.readFile(path.join(ws, '.situation-board', MARKER), 'utf-8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
  const at = (JSON.parse(raw) as { revoked_at?: unknown }).revoked_at;
  if (typeof at !== 'string' || Number.isNaN(Date.parse(at))) throw new Error(`${MARKER} cannot be read`);
  return at;
}

/** Records in the workspace that keeping recordings for voices stopped at `at` (never earlier than a stop already recorded). */
export async function markRevoked(ws: string, at: string): Promise<void> {
  const before = await readMarker(ws).catch(() => null);
  if (before && Date.parse(before) >= Date.parse(at)) return;
  const dir = await workspaceEntry(ws, path.join(ws, '.situation-board'), true);
  await fsp.mkdir(dir, { recursive: true });
  await atomicWrite(path.join(dir, MARKER), `${JSON.stringify({ revoked_at: at }, null, 2)}\n`);
}

/** The deadline of a recording kept now for `days`. */
export function temporaryFrom(now: Date, days: number): TemporaryAudio {
  return { since: now.toISOString(), until: new Date(now.getTime() + days * DAY_MS).toISOString() };
}

/** A deadline as stored, or undefined: both instants must be readable, and `until` after `since`. */
export function parseTemporary(until: unknown, since: unknown): TemporaryAudio | undefined {
  if (typeof until !== 'string' || typeof since !== 'string') return undefined;
  const u = Date.parse(until);
  const s = Date.parse(since);
  return Number.isNaN(u) || Number.isNaN(s) || u <= s ? undefined : { until, since };
}

/**
 * Why a recording kept for voices is no longer usable, or null while it is. A deadline that cannot be read never
 * reaches here: `parseTemporary` refuses it, and the reader then treats the recording as gone (see meetingFolder.ts).
 */
export function lapsed(t: TemporaryAudio, retention: Pick<Retention, 'revoked_at'>, now: Date = voiceClock.now()): { why: 'expired' | 'revoked'; at: string } | null {
  if (retention.revoked_at && Date.parse(t.since) <= Date.parse(retention.revoked_at)) {
    return { why: 'revoked', at: new Date(Math.min(Date.parse(retention.revoked_at), Date.parse(t.until))).toISOString() };
  }
  return Date.parse(t.until) <= now.getTime() ? { why: 'expired', at: t.until } : null;
}

/** A digest's recording as its update records it (DigestRecording), as far as keeping it for voices goes. */
interface RecordedAudio { file: string | null; source_sha256?: string; audio_until?: string; audio_since?: string }

/**
 * The recordings a digest kept for voices, by file name in its materials, with each one's deadline (null when it cannot
 * be read: no longer kept). A file the digest also keeps otherwise (a kept file, or a recording kept for good with the
 * same bytes) is not one of them: it is never removed from here.
 */
export function temporaryFiles(u: { digest_meetings: { files: { file: string }[]; recordings?: RecordedAudio[] }[] }): Map<string, TemporaryAudio | null> {
  const out = new Map<string, TemporaryAudio | null>();
  const kept = new Set<string>();
  for (const m of u.digest_meetings) {
    for (const f of m.files) kept.add(f.file);
    for (const r of m.recordings ?? []) {
      if (!r.file) continue;
      if (r.audio_until === undefined && r.audio_since === undefined) kept.add(r.file);
      else out.set(r.file, parseTemporary(r.audio_until, r.audio_since) ?? null);
    }
  }
  for (const name of kept) out.delete(name);
  return out;
}

/** The recordings a digest kept for voices that are no longer kept now, with why and since when. */
export function lapsedFiles(u: Parameters<typeof temporaryFiles>[0], retention: Pick<Retention, 'revoked_at'>, now: Date = voiceClock.now()): Map<string, { why: 'expired' | 'revoked'; at: string }> {
  const out = new Map<string, { why: 'expired' | 'revoked'; at: string }>();
  for (const [name, t] of temporaryFiles(u)) {
    const gone = t ? lapsed(t, retention, now) : { why: 'expired' as const, at: now.toISOString() };
    if (gone) out.set(name, gone);
  }
  return out;
}

/** The recorded bytes (the recording's hash) of each recording a digest kept for voices, by file name. */
export function temporaryHashes(u: Parameters<typeof temporaryFiles>[0]): Map<string, string> {
  const owned = temporaryFiles(u);
  const out = new Map<string, string>();
  for (const m of u.digest_meetings) for (const r of m.recordings ?? []) if (r.file && owned.has(r.file) && r.source_sha256) out.set(r.file, r.source_sha256);
  return out;
}
