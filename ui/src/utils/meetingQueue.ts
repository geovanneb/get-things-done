import type { QueuedMeeting, RecordingState } from '@/types';

/** How recently audio must have arrived for a recording to count as still going in some page. */
export const RECORDING_ELSEWHERE_MS = 30_000;

/** How often the queue is asked again while a recording exists: nothing announces audio arriving or a page that crashed. */
export const RECORDING_REFRESH_MS = 10_000;

/**
 * Audio arrived a moment before `now`: some page is recording it, even if not this one. A block dated after `now` (the
 * clock was set back since) is no proof that audio is still arriving, so it counts as stale, not recent: an interrupted
 * recording then shows as interrupted instead of hiding until the clock catches up.
 */
export function recordingElsewhere(m: QueuedMeeting, now = Date.now()): boolean {
  const last = m.live?.state === 'recording' ? m.live.last_block_at : null;
  if (!last) return false;
  const age = now - Date.parse(last);
  return age >= 0 && age < RECORDING_ELSEWHERE_MS;
}

/** Some meeting has a recording open (going, or interrupted and not finished yet). */
export const hasOpenRecording = (queue: QueuedMeeting[]): boolean => queue.some((m) => m.live?.state === 'recording');

/**
 * When to ask the queue again, so a recording whose audio stopped is seen as interrupted on time: just after the
 * newest block of the soonest recording gets too old. Never longer than RECORDING_ELSEWHERE_MS and a second, so the
 * timer stays well within what setTimeout takes. Null when no recording counts as going at `now`.
 */
export function recheckIn(queue: QueuedMeeting[], now = Date.now()): number | null {
  const left = queue.filter((m) => recordingElsewhere(m, now)).map((m) => Date.parse(m.live!.last_block_at!) + RECORDING_ELSEWHERE_MS - now);
  return left.length ? Math.min(Math.max(0, Math.min(...left)) + 100, RECORDING_ELSEWHERE_MS + 1_000) : null;
}

/** How many meetings the queue shows before "Show more". */
export const SHOWN_MEETINGS = 5;

/** When a recording made in the dashboard started, from its file name, which the dashboard gives it. Null for anything else. */
function recordingStart(m: QueuedMeeting): { minutes: number; seconds?: number } | null {
  for (const f of m.files) {
    // Made in the dashboard: an upload with a name like this is no proof of when it was.
    if (!f.capture || !f.recording) continue;
    const name = /^recording-(\d{4})(\d\d)(\d\d)-(\d\d)(\d\d)(-\d+)?\.wav$/.exec(f.name);
    if (!name || Number(name[4]) > 23 || Number(name[5]) > 59) continue;
    // Recorded on another day than the meeting's date says: a time beside that date would mislead.
    if (`${name[1]}-${name[2]}-${name[3]}` !== m.meeting_date) continue;
    return { minutes: Number(name[4]) * 60 + Number(name[5]), seconds: f.recording.seconds };
  }
  return null;
}

/** When a recorded meeting ran, as `14:58–15:01`: from its start to the length of its transcript. Null when not known. */
export function meetingPeriod(m: QueuedMeeting): string | null {
  const start = recordingStart(m);
  if (!start) return null;
  const two = (n: number) => String(n).padStart(2, '0');
  const at = (minutes: number) => `${two(Math.floor(minutes / 60) % 24)}:${two(minutes % 60)}`;
  return start.seconds ? `${at(start.minutes)}–${at(start.minutes + Math.max(1, Math.round(start.seconds / 60)))}` : at(start.minutes);
}

/**
 * Something about this meeting waits for the user: it is always shown, however old. `installed` are the downloaded
 * models, when known: a recording waiting for one that is not waits for the user.
 */
/**
 * The model a waiting recording will really be transcribed with, the way the server's worker picks it: its own target,
 * fixed when it was finished, else the model chosen in Settings now (an upload has no target), then what that model
 * runs as here (a GPU model not verified here runs as its CPU counterpart). Null when it cannot be told.
 */
export function recordingModel(r: Pick<RecordingState, 'target'>, runnable: Record<string, string> = {}, chosen: string | null = null): string | null {
  const model = r.target?.model ?? chosen;
  return model ? runnable[model] ?? model : null;
}

/** The model a waiting recording needs and that is not downloaded, or null: until it is, the worker skips the recording. */
export function missingModel(r: Pick<RecordingState, 'status' | 'target'>, installed: string[] | null, runnable: Record<string, string> = {}, chosen: string | null = null): string | null {
  if (r.status !== 'pending' || installed === null) return null;
  const model = recordingModel(r, runnable, chosen);
  return model && !installed.includes(model) ? model : null;
}

/**
 * The model a recording that waits for a missing model can switch to ("Use <model>"), or null: the model chosen in
 * Settings, only when it is downloaded, runs as itself here (a GPU model not verified here would run as its CPU
 * counterpart, which the server refuses) and is not what it waits for already. The same rule as the server's retry.
 */
export function switchModel(r: Pick<RecordingState, 'status' | 'target'>, installed: string[] | null, runnable: Record<string, string> = {}, chosen: string | null = null): string | null {
  if (!chosen || !installed || missingModel(r, installed, runnable, chosen) === null) return null;
  const runs = runnable[chosen] ?? chosen;
  return runs === chosen && chosen !== recordingModel(r, runnable, chosen) && installed.includes(chosen) ? chosen : null;
}

export function needsYou(m: QueuedMeeting, installed: string[] | null = null, runnable: Record<string, string> = {}, chosen: string | null = null): boolean {
  return Boolean(m.live || m.held || m.files.some((f) => {
    const r = f.recording;
    if (!r) return false;
    return missingModel(r, installed, runnable, chosen) !== null || r.status === 'failed' || r.status === 'stopped' || (r.status === 'partial' && !r.accepted);
  }));
}

/** Newest first, by day, then start time, then when it was added. */
export function newestFirst(meetings: QueuedMeeting[]): QueuedMeeting[] {
  const start = (m: QueuedMeeting) => String(recordingStart(m)?.minutes ?? -1).padStart(4, '0');
  const key = (m: QueuedMeeting) => `${m.meeting_date} ${start(m)} ${m.created_at}`;
  return [...meetings].sort((a, b) => key(b).localeCompare(key(a)));
}

/** What the list shows: what needs you first, then the newest others, at most `limit` of them unless searching. */
export function visibleMeetings(meetings: QueuedMeeting[], query: string, all: boolean, installed: string[] | null = null, limit = SHOWN_MEETINGS, runnable: Record<string, string> = {}, chosen: string | null = null): { shown: QueuedMeeting[]; hidden: number } {
  const found = matching(newestFirst(meetings), query);
  if (query.trim() || all) return { shown: found, hidden: 0 };
  const urgent = found.filter((m) => needsYou(m, installed, runnable, chosen));
  const others = found.filter((m) => !needsYou(m, installed, runnable, chosen));
  return { shown: [...urgent, ...others.slice(0, limit)], hidden: Math.max(0, others.length - limit) };
}

/** Meetings whose title, date or expected people hold every word of `query`. */
export function matching(meetings: QueuedMeeting[], query: string): QueuedMeeting[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return meetings;
  return meetings.filter((m) => {
    const text = [m.title, m.meeting_date, ...(m.participants ?? []).map((p) => p.name)].join(' ').toLowerCase();
    return words.every((w) => text.includes(w));
  });
}
