import { TranscriptionModelService, voiceDays } from './transcriptionModels';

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
  /** And never when the disk would have less than this free afterwards. */
  spareBytes: 2 * 1024 ** 3,
};

const DAY_MS = 24 * 60 * 60 * 1000;

export async function readRetention(): Promise<Retention> {
  const settings = await new TranscriptionModelService().readSettings();
  return { days: voiceDays(settings), revoked_at: settings.voice_recordings_revoked_at };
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
interface RecordedAudio { file: string | null; audio_until?: string; audio_since?: string }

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
