/**
 * A recording that is still running after the meeting ended: after some minutes without speech, the recording banner
 * asks whether the meeting has ended. It never stops the recording itself. Kept apart from React, with the clock
 * passed in, so it can be tested on its own.
 *
 * Speech is sustained loudness, not peaks: a key press is a sharp peak with little energy, a sentence is not. Each
 * reading is the RMS of the last moment of sound (the louder of the microphone and the computer's sound, so the other
 * side of a call counts too).
 */

export const QUIET_MINUTES_KEY = 'gtd:recording-quiet-minutes';
/** Off, or minutes of quiet before the first question. */
export const QUIET_CHOICES = [0, 3, 5, 10, 15] as const;
export const DEFAULT_QUIET_MINUTES = 5;

/** The minutes of quiet before the first question; 0 when it is off. Kept in this browser or the desktop app. */
export function quietMinutes(): number {
  try {
    const stored = localStorage.getItem(QUIET_MINUTES_KEY);
    const value = Number(stored);
    return stored !== null && (QUIET_CHOICES as readonly number[]).includes(value) ? value : DEFAULT_QUIET_MINUTES;
  } catch { return DEFAULT_QUIET_MINUTES; }
}

export function setQuietMinutes(minutes: number): void {
  if (!(QUIET_CHOICES as readonly number[]).includes(minutes)) return;
  try { localStorage.setItem(QUIET_MINUTES_KEY, String(minutes)); } catch { /* not kept: the default next time */ }
}

/** Above this RMS (about -36 dBFS), and above the room's own noise, a moment may be speech. */
export const SPEECH_LEVEL = 0.015;
/** Louder than the noise floor by this much (about 10 dB). */
export const FLOOR_RATIO = 3;
/** How fast the noise floor rises to a steady sound: hum stops counting after about 12 s. */
export const FLOOR_RISE_MS = 30_000;
/** Sound for this long (net) is speech: a click, a cough or a bump is not. */
export const SPEECH_START_MS = 1000;
/** One reading never counts for longer than this, even when the timer was held up. */
export const READING_MAX_MS = 400;

/** After the first question: again at these minutes of quiet, then every 30 minutes. */
const LATER_REMINDERS = [15, 30];
const REPEAT_MINUTES = 30;

/** "Not now" to allowing notifications from the recording banner, remembered in this browser. */
export const NOTIFICATIONS_DECLINED_KEY = 'gtd:recording-notifications-declined';

export function notificationsDeclined(): boolean {
  try { return localStorage.getItem(NOTIFICATIONS_DECLINED_KEY) === '1'; } catch { return false; }
}

export function declineNotifications(): void {
  try { localStorage.setItem(NOTIFICATIONS_DECLINED_KEY, '1'); } catch { /* not kept: asked again next recording */ }
}

/**
 * Whether the recording banner offers to allow notifications, so the quiet question can reach someone in another app
 * or tab: in a browser only (the desktop app has its own), while the question is on, when the browser has not been
 * asked yet, and not after "Not now". Only ever from this offer, never the browser's prompt on its own.
 */
export function offerNotifications(o: { desktop: boolean; permission: NotificationPermission | null; quietMinutes: number; declined: boolean }): boolean {
  return !o.desktop && o.permission === 'default' && o.quietMinutes > 0 && !o.declined;
}

/** The tag of a recording's notification: a repeat replaces its own, never another recording's (another tab). */
export function quietNoticeTag(meetingId: string): string {
  return `gtd-recording-quiet-${meetingId}`;
}

/** The minutes of quiet at which the reminders so far were due, for `quietMs` of quiet. Empty when none yet. */
export function remindersDue(minutes: number, quietMs: number): number[] {
  if (minutes <= 0) return [];
  const quiet = quietMs / 60_000;
  // 3 → 3, 15, 30; 15 → 15, 30: each reminder later than the one before.
  const steps: number[] = [];
  for (const at of [minutes, ...LATER_REMINDERS]) if (at > (steps[steps.length - 1] ?? 0)) steps.push(at);
  const due = steps.filter((at) => quiet >= at);
  let next = steps[steps.length - 1]! + REPEAT_MINUTES;
  while (quiet >= next) { due.push(next); next += REPEAT_MINUTES; }
  return due;
}

/**
 * The question to show now: `minutes` is that reminder's minutes of quiet; `id` names the quiet stretch and that
 * reminder, so it changes with each reminder and when the setting moves the reminder to other minutes.
 */
export interface QuietPrompt { id: string; minutes: number; reminder: number }

export class QuietTracker {
  private lastSpeech: number;
  private lastReading: number | null = null;
  /** The noise floor of each source: a noisy microphone must not hide the other side of a call. */
  private floors: number[] = [];
  private score = 0;
  private speaking = false;
  /** Keep recording was chosen at this time: nothing is asked until speech comes after it. */
  private keptAt: number | null = null;
  private stopped = false;

  /** `start`: when the recording started, counted as the last speech. */
  constructor(start: number) {
    this.lastSpeech = start;
  }

  /**
   * How loud the last moment was (RMS, 0 to 1) at `at`, one reading per source (the microphone, then the computer's
   * sound). Each source has its own noise floor; the moment is voiced when either source is.
   */
  hear(levels: number | readonly number[], at: number): void {
    if (this.stopped) return;
    const dt = this.lastReading === null ? 0 : Math.max(0, Math.min(READING_MAX_MS, at - this.lastReading));
    this.lastReading = at;
    let voiced = false;
    const readings = typeof levels === 'number' ? [levels] : levels;
    for (let i = 0; i < readings.length; i++) {
      const level = readings[i]!;
      const loud = Number.isFinite(level) ? Math.max(0, level) : 0;
      const floor = this.floors[i] ?? 0;
      if (loud > Math.max(SPEECH_LEVEL, floor * FLOOR_RATIO)) voiced = true;
      // Falls at once to a quieter moment, rises slowly to a steady sound.
      this.floors[i] = loud < floor ? loud : floor + (loud - floor) * Math.min(1, dt / FLOOR_RISE_MS);
    }
    this.score = Math.max(0, Math.min(2 * SPEECH_START_MS, this.score + (voiced ? dt : -dt)));
    if (this.score >= SPEECH_START_MS) this.speaking = true;
    else if (this.score === 0) this.speaking = false;
    if (this.speaking) this.lastSpeech = at;
  }

  /** The question to show at `at`, with the first one after `minutes` of quiet (0: off); null for none. */
  check(at: number, minutes: number): QuietPrompt | null {
    if (this.stopped || minutes <= 0) return null;
    if (this.keptAt !== null) {
      if (this.lastSpeech <= this.keptAt) return null;
      this.keptAt = null;
    }
    const due = remindersDue(minutes, at - this.lastSpeech);
    if (due.length === 0) return null;
    const minutesNow = due[due.length - 1]!;
    return { id: `${this.lastSpeech}-${minutesNow}`, minutes: minutesNow, reminder: due.length };
  }

  /** Whether `id` is still the question asked at `at`: a late answer (speech resumed, a newer reminder) is not. */
  asks(id: string, at: number, minutes: number): boolean {
    return this.check(at, minutes)?.id === id;
  }

  /** Keep recording: no question until speech resumes and it goes quiet again. */
  keep(at: number): void {
    this.keptAt = at;
  }

  /** The recording ended: nothing more is asked. */
  stop(): void {
    this.stopped = true;
  }
}
