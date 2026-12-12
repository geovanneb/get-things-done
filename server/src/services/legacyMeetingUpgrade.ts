import * as path from 'path';
import { promises as fsp } from 'fs';
import { ContextUpdateService, type LegacyUpgradeResult } from './contextUpdateService';
import { WorkspaceService } from './workspace';
import { atomicWrite } from '../utils/atomicWrite';
import { workspaceEntry } from '../utils/files';
import { readDiskSpace, type DiskReader } from '../utils/diskSpace';

/**
 * The background job that upgrades meetings kept before meeting folders (see ContextUpdateService.upgradeLegacyMeeting),
 * so they can be named and transcribed again without anyone clicking anything. It runs on the routine scheduler's tick
 * (shortly after start, then once a minute), one meeting at a time, yielding between meetings. Opening such a meeting
 * never copies anything in its request: it moves that meeting to the front, and starts the job if it is idle.
 *
 * A meeting whose attempt fails is tried again no sooner than RETRY_MS later, however often its page asks; after
 * MAX_FAILURES failures it is left as it was, and its page says so. The failures are kept in a small file of the
 * workspace (`.situation-board/legacy-meeting-upgrades.json`), so a restart neither forgets them nor retries forever.
 * Recordings an upgrade left out for lack of disk room are copied later, at the lowest priority, once there is room
 * (checked again every RETRY_MS while one waits). Once no meeting waits, the job looks again only hourly (a restored meeting can wait again) or when a page asks.
 */

const contextUpdates = new ContextUpdateService();
const workspace = new WorkspaceService();

export const MAX_FAILURES = 3;
export const RETRY_MS = 5 * 60 * 1000;
const IDLE_MS = 60 * 60 * 1000;
const STATE = 'legacy-meeting-upgrades.json';

let enabled = false;
let running: Promise<void> | null = null;
let again = false;
let idleUntil = 0;
/** Meetings a page asked about, most recent first: they go before the others, also in a run under way. */
let nudged: string[] = [];
/** What a run started by the scheduler or a page uses: the real disk and clock, unless a test sets its own. */
let defaults: UpgradeOptions = {};

interface Failure { count: number; last_at: string }
type Failures = Record<string, Failure>;

async function stateFile(): Promise<string> {
  const ws = workspace.getWorkspacePath();
  const dir = await workspaceEntry(ws, path.join(ws, '.situation-board'), true);
  return path.join(dir, STATE);
}

/** The failures so far, by `<update id>/<meeting id>`; none when the file is missing or cannot be read as such. */
async function readFailures(): Promise<Failures> {
  const raw = await fsp.readFile(await stateFile(), 'utf-8').catch((err: NodeJS.ErrnoException) => { if (err.code === 'ENOENT') return null; throw err; });
  if (raw === null) return {};
  let data: unknown;
  try { data = JSON.parse(raw); } catch { return {}; }
  const failures = (data && typeof data === 'object' ? (data as Record<string, unknown>)['failures'] : null) as Record<string, unknown> | null;
  const out: Failures = {};
  for (const [key, value] of Object.entries(failures && typeof failures === 'object' ? failures : {})) {
    const v = (value && typeof value === 'object' ? value : {}) as Record<string, unknown>;
    if (/^CU-\d{4}-\d{4}\/[A-Z0-9-]+$/.test(key) && typeof v['count'] === 'number' && typeof v['last_at'] === 'string') out[key] = { count: v['count'], last_at: v['last_at'] };
  }
  return out;
}

async function writeFailures(failures: Failures): Promise<void> {
  const file = await stateFile();
  await fsp.mkdir(path.dirname(file), { recursive: true });
  await atomicWrite(file, `${JSON.stringify({ failures }, null, 2)}\n`);
}

export interface UpgradeOptions {
  disk?: DiskReader;
  now?: () => Date;
  /** Between two meetings: lets other work run first. */
  pause?: () => Promise<void>;
}

export type JobResult = LegacyUpgradeResult | { meeting: string; update_id: string; result: 'retry' | 'later' | 'topped_up' | 'top_up_waiting' | 'top_up_nothing'; error?: string };

const yieldTurn = () => new Promise<void>((resolve) => { setImmediate(resolve); });

/** Upgrades every meeting that waits, one at a time, the one a page asked about last first. Returns each attempt. */
export async function upgradeLegacyMeetings(options: UpgradeOptions = defaults): Promise<JobResult[]> {
  const now = options.now ?? (() => new Date());
  const pause = options.pause ?? yieldTurn;
  const waiting = await contextUpdates.legacyMeetings();
  const failures = await readFailures();
  const out: JobResult[] = [];
  while (waiting.length) {
    // Chosen again before each meeting: a page opened meanwhile goes next.
    const rank = (id: string) => { const i = nudged.indexOf(id); return i < 0 ? nudged.length : i; };
    waiting.sort((a, b) => rank(a.meeting) - rank(b.meeting));
    const { update_id, meeting } = waiting.shift()!;
    nudged = nudged.filter((id) => id !== meeting);
    const key = `${update_id}/${meeting}`;
    const failed = failures[key];
    if (failed && now().getTime() - Date.parse(failed.last_at) < RETRY_MS) { out.push({ meeting, update_id, result: 'later' }); continue; }
    try {
      out.push(await contextUpdates.upgradeLegacyMeeting(update_id, meeting, { now: now(), disk: options.disk ?? readDiskSpace }));
      if (failed) { delete failures[key]; await writeFailures(failures).catch(() => {}); }
    } catch (err) {
      // Locked by another window, a file that cannot be read now, a copy that failed: tried again later.
      const count = (failed?.count ?? 0) + 1;
      failures[key] = { count, last_at: now().toISOString() };
      if (count >= MAX_FAILURES) {
        // Only once the outcome is recorded is the count forgotten: until then the next attempt records it.
        const gaveUp = await contextUpdates.giveUpLegacyUpgrade(update_id, meeting, now()).then(() => true, () => false);
        if (gaveUp) delete failures[key];
      }
      await writeFailures(failures).catch(() => {});
      out.push({ meeting, update_id, result: 'retry', error: (err as Error).message });
    }
    await pause();
  }
  // Then, at the lowest priority, recordings an upgrade left out for lack of disk room, once there is room.
  for (const { update_id, meeting } of await contextUpdates.legacyTopUps()) {
    const key = `${update_id}/${meeting}-AUDIO`;
    const failed = failures[key];
    if (failed && (failed.count >= MAX_FAILURES || now().getTime() - Date.parse(failed.last_at) < RETRY_MS)) { out.push({ meeting, update_id, result: 'later' }); continue; }
    try {
      const done = await contextUpdates.topUpLegacyRecording(update_id, meeting, { now: now(), disk: options.disk ?? readDiskSpace });
      out.push({ meeting, update_id, result: done.result === 'installed' ? 'topped_up' : done.result === 'later' ? 'later' : done.result === 'waiting' ? 'top_up_waiting' : 'top_up_nothing' });
      if (failed) { delete failures[key]; await writeFailures(failures).catch(() => {}); }
    } catch (err) {
      // After MAX_FAILURES the recording simply stays in its update, playable there; it is not tried again.
      failures[key] = { count: (failed?.count ?? 0) + 1, last_at: now().toISOString() };
      await writeFailures(failures).catch(() => {});
      out.push({ meeting, update_id, result: 'retry', error: (err as Error).message });
    }
    await pause();
  }
  return out;
}

/** Runs the job unless it is running (then once more after it, for a page that asked), and not while idle. Never throws. */
export function scheduleLegacyUpgrades(options: UpgradeOptions = defaults): Promise<void> {
  if (!enabled) return Promise.resolve();
  if (running) { again = true; return running; }
  if (Date.now() < idleUntil && !nudged.length) return Promise.resolve();
  running = (async () => {
    do {
      again = false;
      try {
        const results = await upgradeLegacyMeetings(options);
        // Nothing waits: look again hourly. Only meetings waiting for their retry time: look again then.
        idleUntil = results.some((r) => r.result !== 'later') ? 0 : Date.now() + (results.length ? RETRY_MS : IDLE_MS);
      } catch { /* no workspace yet: the next tick tries again */ }
    } while (again && nudged.length);
  })().finally(() => { running = null; });
  return running;
}

/**
 * A page opened a meeting that waits for its upgrade: it goes first. Copies nothing in the request, and starts the job
 * only when it is not running; a meeting that failed recently still waits for its retry time.
 */
export function nudgeLegacyUpgrade(meetingId: string): void {
  nudged = [meetingId, ...nudged.filter((id) => id !== meetingId)].slice(0, 20);
  if (!running) void scheduleLegacyUpgrades();
}

/** The scheduler starts and stops the job with the server. Until then a nudge only orders the queue. */
export function enableLegacyUpgrades(on: boolean): void {
  enabled = on;
  idleUntil = 0;
}

/** For tests: the disk and clock every run uses from now on (never the host's). */
export function setLegacyUpgradeDefaults(options: UpgradeOptions): void {
  defaults = options;
}

/** For tests: which meetings were nudged, first one first. */
export function nudgedMeetings(): string[] {
  return [...nudged];
}

/** For tests: the job as it runs now, if it does. */
export function runningLegacyUpgrades(): Promise<void> | null {
  return running;
}
