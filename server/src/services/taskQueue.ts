import * as path from 'path';
import * as fsp from 'fs/promises';
import { randomBytes } from 'crypto';
import { AgentRunnerService, runEvents } from './agentRunner';
import { TaskRunService, onBeforeTaskRunStop, onTaskRunClosed, type RunKind } from './taskRunner';
import { readTaskRun, mayBeLive, unfinished, type TaskRun } from './taskRunRecord';
import { processAlive } from './runState';
import { WorkspaceService, selectedWorkspacePath, withWorkspacePath } from './workspace';
import { topLevelName, workspaceEntry, writeWorkspaceFile } from '../utils/files';
import { lock, unlock } from '../utils/fileLock';

/**
 * The waiting line of background task runs (#585 part 5b).
 *
 * Tasks added while another run goes wait in line, first in, first out; when a run the line started ends (however it
 * ends), the next one is started exactly as a click on its Start would, with the task version and account the page
 * showed when it was added. A task that changed since, is no longer eligible or that someone else works on is **not
 * started** (said, kept in the list for the user); anything that would refuse every next task too pauses the line.
 *
 * The line lives in this dashboard process only: that list is the only thing that can start a task. A small file
 * (`.situation-board/task-queue.json`) shows it to the pages and to other dashboards: task ids, states, positions and
 * codes, never a version or an account, so nothing written there can start anything. After a restart, or when its
 * dashboard closed, the file only says those tasks were not started; each needs a fresh Start.
 */

export type QueueState = 'waiting' | 'starting' | 'not_started';

interface Item {
  queue_id: string;
  task_id: string;
  seen: string;
  seen_revision: string;
  account: string;
  /** The kind of run the page offered (a first run, or an update after Request changes): started as that or not at all. */
  kind: RunKind;
  queued_at: string;
  state: QueueState;
  reason?: string;
  /** Run ids of the line's own starts of it that were taken back before launch: their records are not "meanwhile". */
  tried?: string[];
}

interface Line {
  ws: string;
  items: Item[];
  /** Paused: nothing new starts. `pausedReason`: why the line paused itself (none when the user paused it). */
  paused: boolean;
  pausedReason?: string;
  /** Changes on every pause, resume and removal of the item being started: a start decided before is not launched. */
  token: number;
  /** The run the line started last and has not seen end yet: nothing else starts from the line until it has. */
  barrier: { id: string; runId: string } | null;
  retry: NodeJS.Timeout | null;
  retryMs: number;
  /** While a run elsewhere is waited for: nothing but the timer looks again before this time. */
  backoffUntil: number;
  /** Since when a run ending for the account or the plan (anywhere in the workspace) pauses the line. */
  watchFrom: string;
  heartbeat: NodeJS.Timeout | null;
}

/** An entry as the page sees it. */
export interface QueueEntryView { queue_id: string; task_id: string; state: QueueState; reason?: string; position: number | null; queued_at: string }

/** The line as the page sees it. */
export interface TaskQueueView {
  /** Where the line is kept: this dashboard, another one still open, or one that closed (nothing will start). */
  where: 'here' | 'elsewhere' | 'closed' | 'none';
  /** The line's state as shown: Start the line again names it, so an old request never undoes a newer pause. */
  generation: number;
  paused: boolean;
  paused_reason: string | null;
  items: QueueEntryView[];
}

export const MAX_ITEMS = 50;
const RETRY_MIN_MS = 15_000;
const RETRY_MAX_MS = 60_000;
const HEARTBEAT_MS = 10_000;
/** A start refused for these: something is still going. Only these put the item back, first in line. */
const WAIT_CODES = new Set(['busy', 'running_elsewhere', 'lease_lost']);
/** A start refused for these would refuse every next task too: the item goes back first, and the line pauses. */
const PAUSE_CODES = new Set(['account_changed', 'runner_problem', 'workspace_changed', 'windows', 'no_command', 'line_paused', 'lease_unreadable', 'line_elsewhere']);
/** A run that ended for these: the next would end the same way, so the line pauses. */
const PAUSE_REASONS = new Set(['sign_in', 'plan_limit', 'api_key', 'not_trusted', 'cleanup_uncertain']);
/** Codes said for a task not started from the line; anything else is "other". */
const NOT_STARTED = new Set([
  'changed', 'owned', 'status', 'rework', 'meeting', 'no_deliverables', 'bad_row', 'cancelled_rows', 'not_pending', 'fill_file',
  'no_template', 'format', 'format_mismatch', 'existing_work', 'not_found', 'stopped', 'task_busy', 'restarted', 'ran_meanwhile', 'other',
]);

const QUEUE_ID = /^[0-9a-f]{32}$/;
const TASK_ID = /^TASK-\d{4}-\d{4}$/;
const STAMP = /^[0-9A-Za-z:.+\- ]{1,64}$/;
const REVISION = /^[0-9a-f]{8,64}$/;
const ACCOUNT = /^[0-9a-f]{64}$/;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;
const CODE = /^[a-z_]{1,40}$/;
const STATES: readonly QueueState[] = ['waiting', 'starting', 'not_started'];
const QUEUE_FILE = '.situation-board/task-queue.json';

/** This dashboard process. */
let SESSION = randomBytes(16).toString('hex');
const lines = new Map<string, Line>();
let disarmed = false;
const workspaceService = new WorkspaceService();

function httpError(status: number, message: string, code?: string): Error {
  return Object.assign(new Error(message), { statusCode: status }, code ? { details: { code } } : {});
}

function lineOf(ws: string): Line {
  let line = lines.get(ws);
  if (!line) {
    line = { ws, items: [], paused: false, token: 0, barrier: null, retry: null, retryMs: RETRY_MIN_MS, backoffUntil: 0, watchFrom: new Date().toISOString(), heartbeat: null };
    lines.set(ws, line);
  }
  return line;
}

function entries(items: Array<Pick<Item, 'queue_id' | 'task_id' | 'state' | 'reason' | 'queued_at'>>): QueueEntryView[] {
  let n = 0;
  return items.map((i) => ({
    queue_id: i.queue_id, task_id: i.task_id, state: i.state, queued_at: i.queued_at,
    ...(i.reason ? { reason: i.reason } : {}),
    position: i.state === 'not_started' ? null : ++n,
  }));
}

function viewHere(line: Line): TaskQueueView {
  return { where: line.items.length ? 'here' : 'none', generation: line.token, paused: line.paused, paused_reason: line.pausedReason ?? null, items: entries(line.items) };
}

// ---- The display file: what the pages and other dashboards may know. Never a version or an account. ----

interface Shown { session: string; pid: number; heartbeat_at: string; paused: boolean; paused_reason?: string; items: QueueEntryView[] }

function cleanShown(value: unknown): Shown | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const r = value as Record<string, unknown>;
  if (typeof r['session'] !== 'string' || !QUEUE_ID.test(r['session'])) return null;
  if (typeof r['heartbeat_at'] !== 'string' || !ISO.test(r['heartbeat_at'])) return null;
  if (!Number.isInteger(r['pid']) || (r['pid'] as number) <= 0) return null;
  if (typeof r['paused'] !== 'boolean' || !Array.isArray(r['items']) || r['items'].length > MAX_ITEMS) return null;
  const items: QueueEntryView[] = [];
  for (const raw of r['items']) {
    if (!raw || typeof raw !== 'object') return null;
    const i = raw as Record<string, unknown>;
    if (typeof i['queue_id'] !== 'string' || !QUEUE_ID.test(i['queue_id'])) return null;
    if (typeof i['task_id'] !== 'string' || !TASK_ID.test(i['task_id'])) return null;
    if (typeof i['state'] !== 'string' || !STATES.includes(i['state'] as QueueState)) return null;
    if (typeof i['queued_at'] !== 'string' || !ISO.test(i['queued_at'])) return null;
    const reason = typeof i['reason'] === 'string' && NOT_STARTED.has(i['reason']) ? i['reason'] : undefined;
    items.push({ queue_id: i['queue_id'], task_id: i['task_id'], state: i['state'] as QueueState, queued_at: i['queued_at'], ...(reason ? { reason } : {}), position: null });
  }
  const shown: Shown = { session: r['session'], pid: r['pid'] as number, heartbeat_at: r['heartbeat_at'], paused: r['paused'], items: entries(items) };
  if (typeof r['paused_reason'] === 'string' && CODE.test(r['paused_reason'])) shown.paused_reason = r['paused_reason'];
  return shown;
}

/**
 * Whether another dashboard keeps this line: its process is still there (probed, never signalled). A quiet heartbeat
 * is not enough to call it closed: a paused or slow dashboard may still start tasks, so it counts as open. This process
 * under another session (a restart) or a process that is gone: closed.
 */
function keptElsewhere(shown: Shown): boolean {
  if (shown.pid === process.pid) return false;
  return processAlive(shown.pid);
}

/**
 * The first reason a task run anywhere in the workspace (another dashboard too) ended for the account or the plan
 * after `since`: the next start would end the same way.
 */
async function pauseReasonSince(ws: string, since: string): Promise<string | null> {
  const dir = await workspaceEntry(ws, path.join(ws, '.situation-board', 'task-runs'), true).catch(() => null);
  const names = dir ? await fsp.readdir(dir).catch(() => [] as string[]) : [];
  for (const n of names) {
    if (!/^TASK-\d{4}-\d{4}\.json$/.test(n)) continue;
    const run = await readTaskRun(ws, n.slice(0, -5)).catch(() => null);
    if (run?.ended_at && run.ended_at > since && run.reason && PAUSE_REASONS.has(run.reason)) return run.reason;
  }
  return null;
}

/** Changes the shown line under a lock every dashboard takes, so two never both admit work for this workspace. */
async function underLineLock<T>(ws: string, fn: () => Promise<T>): Promise<T> {
  const file = await shownFile(ws);
  await fsp.mkdir(path.dirname(file), { recursive: true });
  const held = await lock(`${file}.lock`, 5_000, () => httpError(409, 'The waiting line is being changed elsewhere. Try again in a moment.', 'queue_busy'));
  try { return await fn(); } finally { await unlock(held); }
}

async function shownFile(ws: string): Promise<string> {
  return workspaceEntry(ws, path.join(ws, ...QUEUE_FILE.split('/')), true);
}

async function readShown(ws: string): Promise<Shown | null> {
  try {
    const file = await shownFile(ws);
    if (!(await fsp.lstat(file)).isFile()) return null;
    return cleanShown(JSON.parse(await fsp.readFile(file, 'utf-8')));
  } catch {
    return null;
  }
}

/** Writes this dashboard's line for the pages (or removes it when empty). Best effort: the line never depends on it. */
async function publish(line: Line): Promise<void> {
  try {
    const file = await shownFile(line.ws);
    if (!line.items.length) {
      const now = await readShown(line.ws);
      if (now?.session === SESSION) await fsp.rm(file, { force: true });
      return;
    }
    const shown: Shown = {
      session: SESSION, pid: process.pid, heartbeat_at: new Date().toISOString(), paused: line.paused,
      ...(line.pausedReason ? { paused_reason: line.pausedReason } : {}), items: entries(line.items),
    };
    await writeWorkspaceFile(line.ws, file, `${JSON.stringify(shown, null, 2)}\n`);
  } catch { /* the pages then see less; nothing starts or stops because of it */ }
}

function keepFresh(line: Line): void {
  if (line.items.length && !line.heartbeat) {
    line.heartbeat = setInterval(() => void publish(line), HEARTBEAT_MS);
    line.heartbeat.unref?.();
  }
  if (!line.items.length && line.heartbeat) {
    clearInterval(line.heartbeat);
    line.heartbeat = null;
  }
}

function changed(line: Line): void {
  keepFresh(line);
  void publish(line);
}

export class TaskQueueService {
  constructor(private readonly runs: TaskRunService = new TaskRunService()) {}

  /** The line of the workspace shown: this dashboard's, or another dashboard's as its file says (read only). */
  async get(): Promise<TaskQueueView> {
    const ws = workspaceService.getWorkspacePath();
    const line = lines.get(ws);
    if (line?.items.length) return viewHere(line);
    const shown = await readShown(ws);
    if (!shown || shown.session === SESSION || !shown.items.length) return { where: 'none', generation: 0, paused: false, paused_reason: null, items: [] };
    if (keptElsewhere(shown)) return { where: 'elsewhere', generation: 0, paused: shown.paused, paused_reason: shown.paused_reason ?? null, items: shown.items };
    // The dashboard that kept it closed (a restart, too): those tasks were not started and never will be by themselves.
    return {
      where: 'closed', generation: 0, paused: true, paused_reason: 'restarted',
      items: entries(shown.items.map((i) => ({ ...i, state: 'not_started' as const, reason: i.state === 'not_started' ? i.reason : 'restarted' }))),
    };
  }

  /**
   * Whether the task waits in a line: this dashboard's, or one another open dashboard shows. A direct Start of it is
   * then refused: one way in.
   */
  static async queued(ws: string, id: string): Promise<boolean> {
    if (lines.get(ws)?.items.some((i) => i.task_id === id && i.state !== 'not_started')) return true;
    const shown = await readShown(ws);
    return !!shown && shown.session !== SESSION && keptElsewhere(shown) && shown.items.some((i) => i.task_id === id && i.state !== 'not_started');
  }

  /**
   * Adds the task to the line with the version and account the page showed. Checked like a start (eligible now, not
   * already in line), under the lock every dashboard takes for the line, and shown before the lock is let go. A paused
   * line stays paused.
   */
  async add(input: { task_id: unknown; seen: unknown; seen_revision: unknown; account: unknown; kind?: unknown }): Promise<TaskQueueView> {
    if (disarmed) throw httpError(409, 'The dashboard is closing.', 'closing');
    const ws = workspaceService.getWorkspacePath();
    const id = typeof input.task_id === 'string' ? input.task_id : '';
    if (!TASK_ID.test(id) || topLevelName(id) !== id) throw httpError(400, 'Invalid task id.');
    const seen = input.seen;
    const revision = input.seen_revision;
    const account = input.account;
    if (typeof seen !== 'string' || !STAMP.test(seen) || typeof revision !== 'string' || !REVISION.test(revision)) {
      throw httpError(400, 'Say which version of the task you saw.');
    }
    if (typeof account !== 'string' || !ACCOUNT.test(account)) throw httpError(400, 'Say which Claude account you saw.');
    // A first run unless the page says otherwise (older pages say nothing); the task must still be that kind now.
    if (input.kind !== undefined && input.kind !== 'first' && input.kind !== 'rework') throw httpError(400, 'Unknown kind of run.');
    const kind: RunKind = input.kind === 'rework' ? 'rework' : 'first';
    if ((await this.runs.eligibility(ws, id)).kind !== kind) throw httpError(409, 'The task changed. Review it again before starting.', 'kind_changed');
    const line = lineOf(ws);
    const view = await underLineLock(ws, async () => {
      // A line another dashboard keeps open (its process is there): one place per workspace.
      const shown = await readShown(ws);
      if (shown && shown.session !== SESSION && shown.items.length && keptElsewhere(shown)) {
        throw httpError(409, 'Another dashboard window keeps the waiting line of this workspace. Add the task there.', 'line_elsewhere');
      }
      if (line.items.some((i) => i.task_id === id && i.state !== 'not_started')) throw httpError(409, 'This task is already waiting in line.', 'already_queued');
      if (TaskRunService.going() === id || mayBeLive(await readTaskRun(ws, id).catch(() => null))) throw httpError(409, 'This task is running now.', 'already_running');
      if (line.items.length >= MAX_ITEMS) throw httpError(409, 'The waiting line is full. Remove a task from it first.', 'queue_full');
      line.items = line.items.filter((i) => i.task_id !== id);
      if (!line.items.some((i) => i.state === 'waiting')) line.watchFrom = new Date().toISOString();
      line.items.push({ queue_id: randomBytes(16).toString('hex'), task_id: id, seen, seen_revision: revision, account, kind, queued_at: new Date().toISOString(), state: 'waiting' });
      keepFresh(line);
      await publish(line);
      return viewHere(line);
    });
    this.wake(line);
    return view;
  }

  /**
   * Start the line again after it paused (by the user or by itself). `generation`: the line's state the page showed; an
   * older request (the line was paused again since) is refused, so it never undoes a newer pause.
   */
  async resume(generation: unknown): Promise<TaskQueueView> {
    if (disarmed) throw httpError(409, 'The dashboard is closing.', 'closing');
    const line = lineOf(workspaceService.getWorkspacePath());
    if (!Number.isInteger(generation) || generation !== line.token) {
      throw httpError(409, 'The waiting line changed since you read it. Read the page again.', 'stale');
    }
    line.paused = false;
    delete line.pausedReason;
    line.token += 1;
    line.retryMs = RETRY_MIN_MS;
    line.backoffUntil = 0;
    line.watchFrom = new Date().toISOString();
    changed(line);
    this.wake(line);
    return viewHere(line);
  }

  /** Pause the line: nothing new starts (a start decided just before is not launched); a run going goes on. */
  async pause(): Promise<TaskQueueView> {
    const line = lineOf(workspaceService.getWorkspacePath());
    this.pauseLine(line);
    return viewHere(line);
  }

  /** Removes one task from the line (waiting or not started; one being started right now is not launched). */
  async remove(queueId: unknown): Promise<TaskQueueView> {
    if (typeof queueId !== 'string' || !QUEUE_ID.test(queueId)) throw httpError(400, 'Say which task to remove from the line.');
    const line = lineOf(workspaceService.getWorkspacePath());
    const item = line.items.find((i) => i.queue_id === queueId);
    if (!item) throw httpError(409, 'That task is not in the line any more. Read the page again.', 'not_queued');
    if (item.state === 'starting') line.token += 1;
    line.items = line.items.filter((i) => i !== item);
    changed(line);
    return viewHere(line);
  }

  private pauseLine(line: Line, reason?: string): void {
    line.paused = true;
    if (reason) line.pausedReason = reason; else delete line.pausedReason;
    line.token += 1;
    if (line.retry) { clearTimeout(line.retry); line.retry = null; }
    line.backoffUntil = 0;
    changed(line);
  }

  /**
   * A task run of this dashboard closed (ended, or never launched). Any run ending for the account or the plan pauses a
   * line with tasks waiting (the next would end the same way), whoever started it; the line's own run also lifts its
   * barrier, and one whose end is not established pauses the line.
   */
  closed(ws: string, id: string, run: TaskRun): void {
    const line = lines.get(ws);
    if (!line) return;
    const ours = !!line.barrier && line.barrier.id === id && line.barrier.runId === run.run_id;
    if (ours) line.barrier = null;
    // This run's own reason is decided here; later starts watch for runs ending after it.
    if (ours && !(run.reason && PAUSE_REASONS.has(run.reason))) line.watchFrom = run.ended_at ?? new Date().toISOString();
    if (run.reason && PAUSE_REASONS.has(run.reason) && (ours || line.items.some((i) => i.state === 'waiting'))) this.pauseLine(line, run.reason);
    else if (ours && (run.status === 'starting' || run.status === 'running' || run.status === 'ending')) this.pauseLine(line, 'uncertain');
    // A run ending frees the slot: a waiting line moves on (unless it waits out a run elsewhere: then its timer does).
    setImmediate(() => this.wake(line));
  }

  /** Moves the line on if it may. */
  wakeLine(line: Line): void { this.wake(line); }

  private wake(line: Line, fromTimer = false): void {
    if (disarmed || line.paused) return;
    if (!fromTimer && Date.now() < line.backoffUntil) return;
    void this.dispatch(line);
  }

  private dispatching = new Set<string>();

  /**
   * Starts the next waiting task when nothing runs and the line runs. One at a time per workspace; it loops only over
   * tasks it did not start (each then marked or the line paused), so it always ends.
   */
  async dispatch(line: Line): Promise<void> {
    if (this.dispatching.has(line.ws)) return;
    this.dispatching.add(line.ws);
    try {
      for (let guard = 0; guard <= MAX_ITEMS; guard++) {
        if (disarmed || line.paused || line.barrier) return;
        let selected: string | null = null;
        try { selected = selectedWorkspacePath(); } catch { /* none */ }
        if (selected !== line.ws) return;
        if (AgentRunnerService.busy() || TaskRunService.going() !== null) return;
        const item = line.items.find((i) => i.state === 'waiting');
        if (!item) return;
        // The line is still this dashboard's to run (no other open dashboard shows one here).
        const shown = await readShown(line.ws);
        if (shown && shown.session !== SESSION && shown.items.length && keptElsewhere(shown)) {
          this.pauseLine(line, 'line_elsewhere');
          return;
        }
        // Run meanwhile from somewhere else (another dashboard, a stale page): never run a second time from the line.
        // Checked here first (cheap), and again under the workspace lease inside the start (`admit`): a run elsewhere
        // can end in between.
        const early = await this.admission(line, item);
        if (early) {
          if (PAUSE_REASONS.has(early)) { this.pauseLine(line, early); return; }
          item.state = 'not_started';
          item.reason = early;
          changed(line);
          continue;
        }
        if (disarmed || line.paused || line.barrier || !line.items.includes(item) || item.state !== 'waiting') return;
        item.state = 'starting';
        const token = line.token;
        changed(line);
        const mayLaunch = () => !disarmed && !line.paused && line.token === token && line.items.includes(item);
        let outcome: { started: string } | { code: string };
        const admit = () => this.admission(line, item);
        try {
          const run = await withWorkspacePath(line.ws, () => this.runs.start(item.task_id, { seen: item.seen, seenRevision: item.seen_revision, account: item.account, kind: item.kind, mayLaunch, admit }));
          outcome = { started: run.run_id };
        } catch (err) {
          // A start that throws after its launch is still a run: the runner keeps it as going until it ends.
          const d = (err as { details?: { code?: unknown } }).details;
          const tookBack = (err as { run_id?: unknown }).run_id;
          if (typeof tookBack === 'string') item.tried = [...(item.tried ?? []), tookBack].slice(-10);
          outcome = TaskRunService.going() === item.task_id ? { started: '' } : { code: typeof d?.code === 'string' && CODE.test(d.code) ? d.code : 'other' };
        }
        if ('started' in outcome) {
          // Out of the line; nothing else starts from it until this run has ended.
          line.barrier = { id: item.task_id, runId: outcome.started || (TaskRunService.runIdOf(item.task_id) ?? '') };
          line.items = line.items.filter((i) => i !== item);
          line.retryMs = RETRY_MIN_MS;
          line.backoffUntil = 0;
          changed(line);
          return;
        }
        const code = outcome.code;
        if (!line.items.includes(item)) continue; // removed while it was being started: never launched
        if (WAIT_CODES.has(code)) {
          item.state = 'waiting';
          changed(line);
          if (code !== 'busy') this.retryLater(line);
          return;
        }
        if (PAUSE_CODES.has(code) || PAUSE_REASONS.has(code)) {
          item.state = 'waiting';
          if (code !== 'line_paused') this.pauseLine(line, code); else changed(line);
          return;
        }
        item.state = 'not_started';
        item.reason = code === 'task_owned' ? 'owned' : NOT_STARTED.has(code) ? code : 'other';
        changed(line);
      }
    } finally {
      this.dispatching.delete(line.ws);
    }
  }

  /**
   * Whether the line may start this task now: a run anywhere in the workspace that ended for the account or the plan
   * since the line last moved on (its reason: the line pauses), or the task worked on elsewhere while it waited (still
   * going, or started or ended after it was added; not one of the line's own taken-back attempts: `ran_meanwhile`).
   */
  private async admission(line: Line, item: Item): Promise<string | null> {
    const pauseFor = await pauseReasonSince(line.ws, line.watchFrom);
    if (pauseFor) return pauseFor;
    const last = await readTaskRun(line.ws, item.task_id).catch(() => null);
    if (!last || item.tried?.includes(last.run_id)) return null;
    const meanwhile = unfinished(last) || last.started_at > item.queued_at || (!!last.ended_at && last.ended_at > item.queued_at);
    return meanwhile ? 'ran_meanwhile' : null;
  }

  /**
   * A run elsewhere is waited for: only this timer looks again (it slows down each time), so the line's own refused
   * attempts never wake it at once.
   */
  private retryLater(line: Line): void {
    line.backoffUntil = Date.now() + line.retryMs;
    if (line.retry) return;
    line.retry = setTimeout(() => { line.retry = null; line.backoffUntil = 0; this.wake(line, true); }, line.retryMs);
    line.retry.unref?.();
    line.retryMs = Math.min(line.retryMs * 2, RETRY_MAX_MS);
  }
}

/** For tests: a fresh process, as after a restart (this process's lines are forgotten). */
export function restartForTests(): void {
  for (const line of lines.values()) {
    if (line.retry) clearTimeout(line.retry);
    if (line.heartbeat) clearInterval(line.heartbeat);
  }
  lines.clear();
  SESSION = randomBytes(16).toString('hex');
  disarmed = false;
}

/**
 * The service whose line moves on when a run ends: registered by the server's routes (and by tests with their own
 * runner). None registered: nothing is started from a line.
 */
let mover: TaskQueueService | null = null;
export function setQueueMover(service: TaskQueueService | null): void { mover = service; }

onTaskRunClosed((ws, id, run) => { mover?.closed(ws, id, run); });
// Shutdown: no new start from any line, before anything is stopped.
onBeforeTaskRunStop(() => {
  disarmed = true;
  for (const line of lines.values()) {
    line.token += 1;
    if (line.retry) clearTimeout(line.retry);
    line.retry = null;
  }
});
// Anything about runs changed (an analysis or apply ending frees the slot too): a waiting line looks again. Cheap: it
// returns at once while anything runs, while paused, or while the run it started has not ended.
runEvents.on('change', (ws: unknown) => {
  const line = typeof ws === 'string' ? lines.get(ws) : undefined;
  if (line && mover && line.items.some((i) => i.state === 'waiting')) { const m = mover; setImmediate(() => m.wakeLine(line)); }
});
