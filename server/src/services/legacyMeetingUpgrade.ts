import { ContextUpdateService, type LegacyUpgradeResult } from './contextUpdateService';
import { readDiskSpace, type DiskReader } from '../utils/diskSpace';

/**
 * The background job that upgrades meetings kept before meeting folders (see ContextUpdateService.upgradeLegacyMeeting),
 * so they can be named and transcribed again without anyone clicking anything. It runs on the routine scheduler's tick
 * (shortly after start, then once a minute), one meeting at a time, yielding between meetings. Opening such a meeting
 * never copies anything itself: it only asks for that meeting to be next (`nudgeLegacyUpgrade`).
 *
 * A meeting whose copy fails is tried again on later ticks; after a few failures in a row it is left as it was, and
 * its page says so. Once no meeting waits, the job looks again only hourly (a restored meeting can wait again) or when
 * a page nudges it.
 */

const contextUpdates = new ContextUpdateService();

const MAX_FAILURES = 3;
const IDLE_MS = 60 * 60 * 1000;

let enabled = false;
let running: Promise<void> | null = null;
let again = false;
let idleUntil = 0;
/** Meetings a page asked about, most recent first: they go before the others. */
let nudged: string[] = [];
const failures = new Map<string, number>();

export interface UpgradeOptions {
  disk?: DiskReader;
  now?: () => Date;
  /** Between two meetings: lets other work run first. */
  pause?: () => Promise<void>;
}

const yieldTurn = () => new Promise<void>((resolve) => { setImmediate(resolve); });

/** Upgrades every meeting that waits, one at a time, nudged ones first. Returns what each attempt came to. */
export async function upgradeLegacyMeetings(options: UpgradeOptions = {}): Promise<(LegacyUpgradeResult | { meeting: string; update_id: string; result: 'retry'; error: string })[]> {
  const now = options.now ?? (() => new Date());
  const pause = options.pause ?? yieldTurn;
  const waiting = await contextUpdates.legacyMeetings();
  const rank = (id: string) => { const i = nudged.indexOf(id); return i < 0 ? nudged.length : i; };
  waiting.sort((a, b) => rank(a.meeting) - rank(b.meeting));
  const out: Awaited<ReturnType<typeof upgradeLegacyMeetings>> = [];
  for (const { update_id, meeting } of waiting) {
    nudged = nudged.filter((id) => id !== meeting);
    try {
      out.push(await contextUpdates.upgradeLegacyMeeting(update_id, meeting, { now: now(), disk: options.disk ?? readDiskSpace }));
      failures.delete(meeting);
    } catch (err) {
      // Locked by another window, a handoff that cannot be read now, a copy that failed: tried again on a later tick.
      const count = (failures.get(meeting) ?? 0) + 1;
      failures.set(meeting, count);
      if (count >= MAX_FAILURES) {
        failures.delete(meeting);
        await contextUpdates.giveUpLegacyUpgrade(update_id, meeting, now()).catch(() => {});
      }
      out.push({ meeting, update_id, result: 'retry', error: (err as Error).message });
    }
    await pause();
  }
  return out;
}

/** Runs the job unless it is running (then once more after it), and not while it is idle. Never throws. */
export function scheduleLegacyUpgrades(): Promise<void> {
  if (!enabled) return Promise.resolve();
  if (running) { again = true; return running; }
  if (Date.now() < idleUntil && !nudged.length) return Promise.resolve();
  running = (async () => {
    do {
      again = false;
      try {
        const results = await upgradeLegacyMeetings();
        idleUntil = results.length ? 0 : Date.now() + IDLE_MS;
      } catch { /* no workspace yet: the next tick tries again */ }
    } while (again);
  })().finally(() => { running = null; });
  return running;
}

/** A page opened a meeting that waits for its upgrade: it goes first. Copies nothing itself. */
export function nudgeLegacyUpgrade(meetingId: string): void {
  nudged = [meetingId, ...nudged.filter((id) => id !== meetingId)].slice(0, 20);
  void scheduleLegacyUpgrades();
}

/** The scheduler starts and stops the job with the server. Until then a nudge only orders the queue (tests rely on it). */
export function enableLegacyUpgrades(on: boolean): void {
  enabled = on;
  idleUntil = 0;
}

/** For tests: which meetings were nudged, first one first. */
export function nudgedMeetings(): string[] {
  return [...nudged];
}
