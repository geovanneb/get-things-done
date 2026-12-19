import * as fsp from 'fs/promises';
import * as path from 'path';
import { createHash, randomBytes } from 'crypto';
import {
  AgentRunnerService, ClaudeCodeAdapter, accountFingerprint, freeTaskSlot, onStopTaskRun, onTaskRunElsewhere, runEvents,
  takeTaskSlot, writeRunnerSettings, type AgentRunnerAdapter, type RunHandle, type RunOutcome, type RunStep, type StopReason,
} from './agentRunner';
import { WorkspaceService, selectedWorkspacePath, withWorkspacePath } from './workspace';
import { TaskService } from './taskService';
import { OutputService } from './outputService';
import { checkTaskOutputs } from './outputCheck';
import { isPlanLimit } from './agentRunner';
import { refuseWhileUpdating } from './appActivity';
import { writeOwner } from './taskOwner';
import {
  HEARTBEAT_MS, isRunId, localKey, localTaskRuns, mayBeLive, readTaskRun, unfinished, writeTaskRun,
  type TaskRun, type TaskRunFinding, type TaskRunReason,
} from './taskRunRecord';
import { topLevelName, workspaceEntry } from '../utils/files';
import { acquireLease, launchUnderLease, releaseLease } from './runSlotLease';

/**
 * Runs a task from the dashboard in the background (#585 part 5): the installed Claude Code runs the workspace's own
 * `/gtd-task <ID>`, with no window, under the workspace's own permission rules (`dontAsk`, project settings only,
 * hooks and MCP servers off); the app never widens them. This first slice runs only a task's first run whose
 * deliverables are Markdown or HTML from a template, one run at a time (the slot shared with analyses and applies),
 * and no waiting line for tasks yet.
 *
 * The task is claimed before launch (an owner record of kind `background`, part 3), so the dashboard does not change
 * it while the run goes; it is released only when the run ended and everything it started is seen gone. Whether it
 * succeeded is decided from the files: the task is in review, the same deliverables are complete, each with its own new
 * file in the task's deliverables folder, a new run log, and the output check (part 4) finds nothing.
 */

/** Limits of a task run (update runs keep their own). */
export const TASK_LIMITS = { maxTurns: 150, timeoutMs: 60 * 60 * 1000 };
/** While the clean-up after a run is not confirmed, it is checked again this often. */
const CLEANUP_POLL_MS = 2_000;

/** Why a task cannot be started in the background (`details.code`); the page words each one. */
export type NotEligible =
  | 'windows' | 'not_found' | 'status' | 'rework' | 'meeting' | 'no_deliverables' | 'bad_row' | 'cancelled_rows'
  | 'not_pending' | 'fill_file' | 'no_template' | 'format' | 'format_mismatch' | 'existing_work' | 'no_command'
  | 'owned' | 'running_elsewhere';

/** What a run started with, to verify it against afterwards. */
interface Snapshot { rows: Array<{ id: string; format: string; template_ref: string }>; started_at: string }

/** A live step, as the page may see it: what kind of call, and the deliverable it wrote, when that is certain. */
export interface TaskRunStep { kind: RunStep['kind']; deliverable?: string }

/** The run as the page sees it: the record plus, while it goes in this dashboard, its last steps. */
export type TaskRunView = TaskRun & {
  steps?: TaskRunStep[]; step_count?: number; last_step_at?: string | null; local?: boolean;
  /** Ended, and the task changed since its result was decided: an earlier run, not the task's state now. */
  earlier?: boolean;
};

interface Going {
  workspace: string;
  id: string;
  run: TaskRun;
  ownerId: string;
  snapshot: Snapshot;
  handle: RunHandle | null;
  stopRequested: StopReason | null;
  steps: TaskRunStep[];
  stepCount: number;
  lastStepAt: string | null;
  heartbeat: NodeJS.Timeout | null;
  /** Set when the run's end is being handled: it is handled once, whatever reports it again. */
  ending: boolean;
  writes: Promise<unknown>;
  done: Promise<void>;
  resolveDone: () => void;
}

const KEEP_STEPS = 50;
const DELIVERABLE_ID = /^[A-Za-z0-9_-]{1,40}$/;
const BACKGROUND_FORMATS = new Set(['md', 'html']);
const WRITE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
/** A refusal of a file-writing tool, read only from a plain-text tool name; any other shape is not a write (never converted). */
const isRefusedWrite = (d: unknown): boolean => {
  if (!d || typeof d !== 'object') return false;
  const name = (d as Record<string, unknown>)['tool_name'];
  return typeof name === 'string' && WRITE_TOOLS.has(name);
};

let going: Going | null = null;
const workspaceService = new WorkspaceService();

/** Told when a run is closed (its end handled, or proven never launched), before the slot is freed: the waiting line. */
type ClosedListener = (workspace: string, id: string, run: TaskRun) => void;
const closedListeners: ClosedListener[] = [];
export function onTaskRunClosed(fn: ClosedListener): void { closedListeners.push(fn); }
/** Called first at shutdown, before anything is stopped: the waiting line stops starting tasks. */
let beforeStop: (() => void) | null = null;
export function onBeforeTaskRunStop(fn: () => void): void { beforeStop = fn; }

function httpError(status: number, message: string, code?: string, extra?: Record<string, unknown>): Error {
  return Object.assign(new Error(message), { statusCode: status }, code ? { details: { code, ...extra } } : {});
}

const notEligible = (code: NotEligible, message: string, extra?: Record<string, unknown>) => httpError(409, message, code, extra);

/**
 * Whether a folder of the task shows work already done: anything in it, hidden files too. Fails closed: a folder that
 * is a file, a link, or cannot be read counts as work there (never as empty). Only a missing folder is empty.
 */
async function hasFiles(ws: string, dir: string): Promise<boolean> {
  try {
    const full = await workspaceEntry(ws, dir);
    return (await fsp.readdir(full)).length > 0;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== 'ENOENT';
  }
}

/** The revision of the task file's bytes, as the task page compares it (same short hash). */
async function taskRevision(ws: string, id: string): Promise<string | null> {
  try {
    const file = await workspaceEntry(ws, path.join(ws, 'tasks', 'active', topLevelName(id), 'task.md'));
    return createHash('sha256').update(await fsp.readFile(file)).digest('hex').slice(0, 32);
  } catch {
    return null;
  }
}

/** A task's background run recorded as going (or ending) somewhere this dashboard does not run it: its task id. */
async function taskRunElsewhere(ws: string): Promise<string | null> {
  const dir = await workspaceEntry(ws, path.join(ws, '.situation-board', 'task-runs'), true).catch(() => null);
  const names = dir ? await fsp.readdir(dir).catch(() => [] as string[]) : [];
  for (const n of names) {
    if (!/^TASK-\d{4}-\d{4}\.json$/.test(n)) continue;
    const id = n.slice(0, -5);
    const run = await readTaskRun(ws, id);
    if (run && localTaskRuns.get(localKey(ws, id)) !== run.run_id && mayBeLive(run)) return id;
  }
  return null;
}

/** A deliverable's id, when a written path is certainly one of its files (`DEL-01_…`, `-`, `.`) in this task. */
function deliverableOf(step: RunStep, taskId: string, ids: string[]): string | undefined {
  const p = step.path;
  if (!p) return undefined;
  const prefix = `tasks/active/${taskId}/deliverables/`;
  if (!p.startsWith(prefix)) return undefined;
  const name = p.slice(prefix.length).toLowerCase();
  if (name.includes('/')) return undefined;
  return ids.find((id) => ['_', '-', '.'].some((sep) => name.startsWith(`${id.toLowerCase()}${sep}`)));
}

export class TaskRunService {
  constructor(private readonly adapter: AgentRunnerAdapter = new ClaudeCodeAdapter()) {}

  /** For tests: whether a task run holds the slot here. */
  static going(): string | null {
    return going ? going.id : null;
  }

  /** The run id of the task's run going here, if it is the one going. */
  static runIdOf(id: string): string | null {
    return going && going.id === id ? going.run.run_id : null;
  }

  /**
   * Whether the task can run in the background now, without changing anything: the first refusal, or the snapshot to
   * start with. Run again under the task's lock right before the claim.
   */
  async eligibility(ws: string, id: string, data?: Record<string, unknown>): Promise<Snapshot> {
    if (process.platform === 'win32') throw notEligible('windows', 'Background runs of tasks are not available on Windows yet: use Run in Claude Code.');
    const name = topLevelName(id);
    const taskDir = path.join(ws, 'tasks', 'active', name);
    let task = data;
    if (!task) {
      const file = await workspaceEntry(ws, path.join(taskDir, 'task.md')).catch(() => null);
      if (!file) throw notEligible('not_found', 'This task is not in the active list.');
      const { parseMarkdown } = await import('../utils/markdown');
      task = parseMarkdown(await fsp.readFile(file, 'utf-8')).data as Record<string, unknown>;
    }
    // The file in the task's folder must be that task (a copied folder could name another).
    if (task['id'] !== name) throw notEligible('not_found', 'This task is not in the active list.');
    const status = typeof task['status'] === 'string' ? task['status'] : '';
    if (status !== 'backlog' && status !== 'ready') {
      throw notEligible('status', 'Background runs start a task that has not been worked on yet. This one is past that: use Run in Claude Code.');
    }
    const requests = task['change_requests'];
    if (Array.isArray(requests) && requests.length) throw notEligible('rework', 'Changes were requested on this task. Reworking it can\'t be done in the background yet: use Run in Claude Code.');
    // The Objective is the file's body: read as it is now (a meeting link anywhere in the task counts).
    const content = await fsp.readFile(path.join(taskDir, 'task.md'), 'utf-8').catch(() => '');
    if (/\]\(\/meetings\//.test(content)) {
      throw notEligible('meeting', 'This task uses a meeting. Its files are checked with a command a background run can\'t use yet: use Run in Claude Code.');
    }
    const rows = Array.isArray(task['deliverables']) ? task['deliverables'] as unknown[] : [];
    if (!rows.length) throw notEligible('no_deliverables', 'Add a deliverable first: the run needs to know what to make.');
    const seen = new Set<string>();
    const out: Snapshot['rows'] = [];
    const outputs = new OutputService();
    for (const raw of rows) {
      const d = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
      const rid = d['id'];
      if (typeof rid !== 'string' || !DELIVERABLE_ID.test(rid) || seen.has(rid.toLowerCase())) throw notEligible('bad_row', 'A deliverable has no id, or the same id twice. Fix the deliverables first.');
      seen.add(rid.toLowerCase());
      if (d['status'] === 'cancelled') throw notEligible('cancelled_rows', 'This task has a cancelled deliverable. Remove it first, or use Run in Claude Code.');
      if (d['status'] !== 'pending') throw notEligible('not_pending', 'A deliverable is already marked as started or done. Background runs start from nothing: use Run in Claude Code.');
      if (d['fill_file'] !== undefined) throw notEligible('fill_file', 'This task answers an attached file. That can\'t be done in the background yet: use Run in Claude Code.');
      const ref = d['template_ref'];
      if (typeof ref !== 'string' || !ref.trim()) throw notEligible('no_template', 'Each deliverable needs an output template. Choose one under Deliverables first.');
      let format: string;
      try {
        format = (await withWorkspacePath(ws, () => outputs.getTemplate(ref))).format.toLowerCase();
      } catch {
        throw notEligible('no_template', 'A deliverable\'s output template could not be found. Choose one under Deliverables first.');
      }
      if (!BACKGROUND_FORMATS.has(format)) {
        throw notEligible('format', 'This task makes a file type that background runs can\'t make yet (they make Markdown and HTML): use Run in Claude Code.', { format: format.toUpperCase().slice(0, 10) });
      }
      // The row says its format itself; one without it is not guessed from the template.
      const rowFormat = typeof d['format'] === 'string' ? d['format'].toLowerCase() : null;
      if (rowFormat !== format) throw notEligible('format_mismatch', 'A deliverable\'s format does not match its output template. Choose the template again under Deliverables.');
      out.push({ id: rid, format, template_ref: ref });
    }
    if (await hasFiles(ws, path.join(taskDir, 'deliverables')) || await hasFiles(ws, path.join(taskDir, 'executions'))) {
      throw notEligible('existing_work', 'This task already has files from earlier work. Background runs start from nothing: use Run in Claude Code.');
    }
    const command = await workspaceEntry(ws, path.join(ws, '.claude', 'commands', 'gtd-task.md')).catch(() => null);
    const readable = command
      ? await fsp.lstat(command).then(async (st) => st.isFile() && (await fsp.access(command, fsp.constants.R_OK).then(() => true, () => false)), () => false)
      : false;
    if (!readable) throw notEligible('no_command', 'This workspace is not set up for Claude Code (its task command is missing). Set up Claude Code for the workspace first.');
    return { rows: out, started_at: new Date().toISOString() };
  }

  /** The task's current or last run; with live steps while this dashboard runs it. */
  async get(id: string): Promise<TaskRunView | null> {
    const ws = workspaceService.getWorkspacePath();
    const name = topLevelName(id);
    if (going && going.workspace === ws && going.id === name) {
      return { ...going.run, steps: [...going.steps], step_count: going.stepCount, last_step_at: going.lastStepAt, local: true };
    }
    const run = await readTaskRun(ws, name);
    if (!run) return null;
    // Recorded as going but not by this dashboard: still going elsewhere, or interrupted (never resumed by itself).
    if (unfinished(run) && !mayBeLive(run)) return { ...run, status: 'failed', reason: run.reason === 'cleanup_uncertain' ? 'cleanup_uncertain' : 'shutdown', local: false };
    if (unfinished(run)) return { ...run, local: false };
    // An ended run's result is the task's state only while the task is as it was then.
    const now = await taskRevision(ws, name);
    return { ...run, local: false, earlier: !run.task_revision || now !== run.task_revision };
  }

  /**
   * Starts the task's run. `seen` / `seenRevision`: the version the page showed; `account`: the runner account the page
   * showed (its fingerprint). Refused (409, with a code) when anything differs or the task cannot run in the background.
   */
  async start(id: string, input: {
    seen: unknown; seenRevision: unknown; account: unknown;
    /** Started from the waiting line: checked right before the spawn (the line still wants it). */
    mayLaunch?: () => boolean;
    /** Started from the waiting line: run under the workspace lease, before the claim; a code refuses the start. */
    admit?: () => Promise<string | null>;
  }): Promise<TaskRunView> {
    if (typeof input.seen !== 'string' || typeof input.seenRevision !== 'string' || !input.seenRevision) {
      throw httpError(400, 'Say which version of the task you saw.');
    }
    if (typeof input.account !== 'string' || !/^[0-9a-f]{64}$/.test(input.account)) throw httpError(400, 'Say which Claude account you saw.');
    refuseWhileUpdating();
    const ws = workspaceService.getWorkspacePath();
    const name = topLevelName(id);
    if (name !== id) throw httpError(400, 'Invalid task id.');

    // Reserved synchronously, before any await: two starts (here or an analysis) never both pass.
    if (!takeTaskSlot(ws, name)) throw httpError(409, 'Another run is going. Try again when it ends.', 'busy');
    const runId = randomBytes(16).toString('hex');
    let resolveDone!: () => void;
    const done = new Promise<void>((r) => { resolveDone = r; });
    const now = new Date().toISOString();
    const current: Going = {
      workspace: ws, id: name, ownerId: '', snapshot: { rows: [], started_at: now },
      run: { task_id: name, run_id: runId, status: 'starting', started_at: now, ended_at: null, heartbeat_at: now, pid: null },
      handle: null, stopRequested: null, steps: [], stepCount: 0, lastStepAt: null, heartbeat: null, ending: false, writes: Promise.resolve(), done, resolveDone,
    };
    going = current;
    localTaskRuns.set(localKey(ws, name), runId);
    runEvents.emit('change', ws);
    let claimed = false;
    let leased = false;
    try {
      await this.eligibility(ws, name);
      // The workspace's run lease, checked and taken in one step across dashboards: an update run or another task's
      // run going elsewhere (or left from before a restart) refuses it.
      const refused = await acquireLease(ws, name, async () => {
        const orphan = await new AgentRunnerService(this.adapter).orphan(ws);
        return orphan ? orphan.update_id : taskRunElsewhere(ws);
      });
      // The lease file cannot be read: nobody can tell whether a run goes elsewhere. Said as such (the waiting line pauses).
      if (refused?.unreadable) throw httpError(409, 'The record of runs in this workspace cannot be read. Check .situation-board/run-slot.json, then try again.', 'lease_unreadable');
      if (refused) throw httpError(409, 'A run started elsewhere may still be going. Wait for it to end.', 'running_elsewhere');
      leased = true;
      // The waiting line's own checks, now that no other dashboard can start a run here (the lease is ours).
      const refusedByLine = input.admit ? await input.admit() : null;
      if (refusedByLine) throw httpError(409, 'The waiting line did not start this task.', refusedByLine);
      const check = await this.adapter.status(ws);
      if (check.problems.length) throw httpError(409, check.problems[0]!.message, 'runner_problem');
      if (accountFingerprint(check) !== input.account) throw httpError(409, 'Another Claude account is signed in for dashboard runs now. Read the page again, then start the task.', 'account_changed');
      if (current.stopRequested) throw httpError(409, 'Stopped before it started.', 'stopped');

      // Decide and claim in one step, under the task's lock: same version, still eligible, nobody else on it.
      await withWorkspacePath(ws, () => new TaskService().underTaskLockWithFile(name, async (file) => {
        if (file.stamp !== input.seen || file.revision !== input.seenRevision) {
          throw httpError(409, 'The task changed since you opened it. Read it again, then start it.', 'changed');
        }
        current.snapshot = { ...(await this.eligibility(ws, name, file.data as unknown as Record<string, unknown>)), started_at: current.run.started_at };
        if (current.stopRequested) throw httpError(409, 'Stopped before it started.', 'stopped');
        const owner = await writeOwner(ws, name, 'claude-code', 'background', new Date(), runId);
        current.ownerId = owner.owner_id;
        claimed = true;
        // The intent, before the launch: a crash from here on still leaves a record that blocks a second writer.
        current.run = await writeTaskRun(ws, { ...current.run, heartbeat_at: new Date().toISOString() });
        await writeRunnerSettings(ws);
        // The launch, under the workspace lease: the lease must still be ours, and the last checks (the selection,
        // Stop) run right before it with nothing awaited in between; its process goes into the lease at once.
        // The handle is kept the moment the process exists: a failure after that is never taken for "not launched".
        current.heartbeat = setInterval(() => this.beat(current), HEARTBEAT_MS);
        current.heartbeat.unref?.();
        await launchUnderLease(ws, () => {
          let selected: string | null = null;
          try { selected = selectedWorkspacePath(); } catch { /* none */ }
          if (selected !== ws) throw httpError(409, 'The dashboard now shows another workspace.', 'workspace_changed');
          if (current.stopRequested) throw httpError(409, 'Stopped before it started.', 'stopped');
          // Started from the waiting line: the line must still want it, decided here with nothing awaited before launch.
          if (input.mayLaunch && !input.mayLaunch()) throw httpError(409, 'The waiting line was paused.', 'line_paused');
          current.handle = this.adapter.start(ws, `/gtd-task ${name}`, (outcome) => { void this.finish(current, outcome); },
            undefined, (step) => this.onStep(current, step), check.launch_key, TASK_LIMITS);
          return current.handle;
        }, (h) => h.pid ?? null);
        if (!current.handle) throw httpError(500, 'The run did not start.');
        // Its process in the run record too: a restart then finds it (probed, never signalled). If that cannot be
        // saved, the run is stopped rather than left untraceable.
        const pid = current.handle.pid ?? null;
        try {
          if (current.run.status === 'starting') {
            current.run = { ...current.run, status: 'running', pid };
            await writeTaskRun(ws, current.run);
          }
        } catch {
          current.stopRequested ??= 'cancelled';
          void current.handle.stop('cancelled');
        }
      }));
      if (current.stopRequested) void current.handle?.stop(current.stopRequested);
      runEvents.emit('change', ws);
      return { ...current.run, steps: [], step_count: 0, last_step_at: null, local: true };
    } catch (err) {
      // Launched, but something after it failed: stopped; the claim, the lease and the slot stay until its end is
      // handled (finish) with everything it started confirmed gone.
      if (current.handle) {
        current.stopRequested ??= 'cancelled';
        void current.handle.stop('cancelled');
      }
      if (!current.handle) {
        // Proven not launched: remove only this claim, and say how it ended.
        if (claimed) {
          await withWorkspacePath(ws, () => new TaskService().releaseBackgroundOwner(name, current.ownerId)).catch(() => false);
          // Taken back by the waiting line before launch (removed or paused): said as stopped, not as a failure.
          const lineTookBack = (err as { details?: { code?: unknown } }).details?.code === 'line_paused';
          // The line knows its own taken-back attempt by this run id (never by time).
          if (lineTookBack) Object.assign(err as object, { run_id: runId });
          current.run = lineTookBack
            ? { ...current.run, status: 'cancelled', reason: 'stopped', ended_at: new Date().toISOString() }
            : { ...current.run, status: 'failed', reason: 'launch_failed', ended_at: new Date().toISOString() };
          await writeTaskRun(ws, current.run).catch(() => {});
        }
        if (leased) await releaseLease(ws);
        this.close(current);
      }
      throw err;
    }
  }

  private beat(current: Going): void {
    if (going !== current) return;
    current.run = { ...current.run, heartbeat_at: new Date().toISOString() };
    void this.save(current).catch(() => {});
  }

  private save(current: Going): Promise<unknown> {
    const snapshot = current.run;
    current.writes = current.writes.then(() => writeTaskRun(current.workspace, snapshot)).catch(() => {});
    return current.writes;
  }

  private onStep(current: Going, step: RunStep): void {
    if (going !== current || current.run.status !== 'running') return;
    const deliverable = deliverableOf(step, current.id, current.snapshot.rows.map((r) => r.id));
    const shown: TaskRunStep = deliverable && (step.kind === 'write' || step.kind === 'edit') ? { kind: step.kind, deliverable } : { kind: step.kind };
    current.stepCount += 1;
    current.lastStepAt = new Date().toISOString();
    current.steps = [...current.steps.slice(1 - KEEP_STEPS), shown];
  }

  /** Stop: only the run the page saw (`runId`). Before launch it never launches; after, its whole tree is ended. */
  async cancel(id: string, runId: unknown): Promise<TaskRunView | null> {
    if (!isRunId(runId)) throw httpError(400, 'Say which run to stop.');
    const ws = workspaceService.getWorkspacePath();
    const name = topLevelName(id);
    const current = going;
    if (!current || current.workspace !== ws || current.id !== name || current.run.run_id !== runId) {
      throw httpError(409, 'That run is not going any more. Read the page again.', 'not_going');
    }
    current.stopRequested ??= 'cancelled';
    if (current.handle) await current.handle.stop('cancelled');
    await Promise.race([current.done, new Promise((r) => setTimeout(r, 8_000))]);
    return this.get(name);
  }

  /** Ends the run at shutdown and waits (bounded) for its record. */
  static async stopRunning(): Promise<void> {
    beforeStop?.();
    const current = going;
    if (!current) return;
    current.stopRequested ??= 'shutdown';
    await current.handle?.stop('shutdown');
    await Promise.race([current.done, new Promise((r) => setTimeout(r, 8_000))]);
  }

  /** The run ended: wait until everything it started is gone, verify the work, then release the task and the slot. */
  private async finish(current: Going, outcome: RunOutcome): Promise<void> {
    if (current.ending) return;
    current.ending = true;
    const stopped = outcome.stopped ?? current.stopRequested ?? undefined;
    current.run = { ...current.run, status: 'ending' };
    await this.save(current);
    runEvents.emit('change', current.workspace);
    // Not confirmed gone: the task stays claimed and the slot taken, and it is checked again until it is (or the
    // dashboard stops, which leaves the record for the user to recover).
    let cleanupConfirmed = outcome.cleanup !== 'uncertain';
    while (!cleanupConfirmed && going === current) {
      await new Promise((r) => setTimeout(r, CLEANUP_POLL_MS));
      cleanupConfirmed = !(current.handle?.alive?.() ?? false);
      if (!cleanupConfirmed && current.stopRequested === 'shutdown') break;
    }
    const result = await this.verdict(current, { ...outcome, stopped }).catch((): Pick<TaskRun, 'status' | 'reason' | 'findings'> => ({ status: 'incomplete', reason: 'verify_failed' }));
    const denials = Array.isArray(outcome.result?.permission_denials) ? outcome.result!.permission_denials! : [];
    const refusedWrites = denials.filter(isRefusedWrite).length;
    const revision = await taskRevision(current.workspace, current.id);
    current.run = {
      ...current.run, ...result, ended_at: new Date().toISOString(), heartbeat_at: new Date().toISOString(),
      refused: denials.length, refused_writes: refusedWrites, turns: typeof outcome.result?.num_turns === 'number' ? outcome.result.num_turns : null,
      ...(revision ? { task_revision: revision } : {}),
      // Not confirmed gone (the dashboard is stopping): recorded as still ending, so the task stays claimed and a
      // restart finds it (its process group is probed) instead of a finished run.
      ...(cleanupConfirmed ? {} : { status: 'ending' as const, reason: 'cleanup_uncertain' as const, ended_at: null }),
    };
    await this.save(current);
    // Released only when nothing it started is left; otherwise the user recovers it on the task page.
    if (cleanupConfirmed) {
      await withWorkspacePath(current.workspace, () => new TaskService().releaseBackgroundOwner(current.id, current.ownerId)).catch((err) => {
        console.error(`Could not release ${current.id} after its background run: ${(err as Error).message}`);
      });
    }
    await releaseLease(current.workspace, !cleanupConfirmed);
    this.close(current, cleanupConfirmed);
  }

  /** How the run ended, from the tool's outcome and then from the files. Never success from the exit code alone. */
  private async verdict(current: Going, outcome: RunOutcome): Promise<Pick<TaskRun, 'status' | 'reason' | 'findings'>> {
    const failed = (reason: TaskRunReason) => ({ status: 'failed' as const, reason });
    switch (outcome.stopped) {
      case 'cancelled': return { status: 'cancelled', reason: 'stopped' };
      case 'shutdown': return failed('shutdown');
      case 'timeout': return failed('timeout');
      case 'api_key': return failed('api_key');
      case 'not_trusted': return failed('not_trusted');
      default: break;
    }
    const r = outcome.result;
    const text = `${typeof r?.result === 'string' ? r.result : ''}\n${outcome.stderr}`;
    if (/failed to authenticate|oauth session expired|not logged in|please run \/login/i.test(text)) return failed('sign_in');
    if (r?.subtype === 'error_max_turns') return failed('max_turns');
    if (r?.is_error === true && typeof r.result === 'string' && isPlanLimit(r.result)) return failed('plan_limit');
    const clean = outcome.exit_code === 0 && r?.subtype === 'success' && r.is_error !== true;
    if (!clean) return failed('did_not_finish');
    return withWorkspacePath(current.workspace, () => this.verify(current, outcome));
  }

  /** The files after a clean end: what makes it a success, or the first reason it is not, with what was found. */
  private async verify(current: Going, outcome: RunOutcome): Promise<Pick<TaskRun, 'status' | 'reason' | 'findings'>> {
    const incomplete = (reason: TaskRunReason, findings: TaskRunFinding[] = []) => ({ status: 'incomplete' as const, reason, findings });
    const ws = current.workspace;
    const reported = outcome.result?.permission_denials;
    const denials: unknown[] = Array.isArray(reported) ? reported : [];
    if (denials.some(isRefusedWrite)) return incomplete('writes_refused');
    // Any other refused step (a command such as a converter or a script, another tool, a refusal in a shape it does not
    // know) also keeps the run from success: the files may look done without the step the work needed. Conservative on
    // purpose; the refused step itself is never kept or shown.
    if (denials.length > 0 || (reported !== undefined && !Array.isArray(reported))) {
      return incomplete('command_refused');
    }
    const taskDir = path.join(ws, 'tasks', 'active', current.id);
    const file = await workspaceEntry(ws, path.join(taskDir, 'task.md'));
    const { parseMarkdown } = await import('../utils/markdown');
    const data = parseMarkdown(await fsp.readFile(file, 'utf-8')).data as Record<string, unknown>;
    if (data['status'] !== 'in_review') return incomplete('not_in_review');
    const rows = (Array.isArray(data['deliverables']) ? data['deliverables'] : []) as Array<Record<string, unknown>>;
    // The same rows as at the start: same ids, each with the template and format it started with.
    const now = rows.map((d) => `${String(d?.['id'])}\u0000${String(d?.['template_ref'])}\u0000${String(d?.['format']).toLowerCase()}`).sort();
    const expected = current.snapshot.rows.map((r) => `${r.id}\u0000${r.template_ref}\u0000${r.format}`).sort();
    if (JSON.stringify(now) !== JSON.stringify(expected)) return incomplete('rows_changed');
    const prefix = `tasks/active/${current.id}/deliverables/`;
    const used = new Set<string>();
    const since = Date.parse(current.snapshot.started_at);
    for (const d of rows) {
      const did = String(d['id']);
      if (d['status'] !== 'complete') return incomplete('not_complete', [{ code: 'not_complete', deliverable: did }]);
      const fp = typeof d['file_path'] === 'string' ? d['file_path'].replace(/\\/g, '/') : '';
      if (!fp.startsWith(prefix) || fp.slice(prefix.length).includes('/') || fp.includes('..')) return incomplete('file_outside', [{ code: 'file_outside', deliverable: did }]);
      if (used.has(fp)) return incomplete('same_file', [{ code: 'same_file', deliverable: did }]);
      used.add(fp);
      const full = await workspaceEntry(ws, path.join(ws, ...fp.split('/'))).catch(() => null);
      const st = full ? await fsp.lstat(full).catch(() => null) : null;
      if (!st || !st.isFile() || st.mtimeMs < since - 1000) return incomplete('file_old', [{ code: 'file_old', deliverable: did }]);
    }
    if (!(await hasFiles(ws, path.join(taskDir, 'executions')))) return incomplete('no_new_log');
    const check = await checkTaskOutputs(current.id);
    if (check.findings.length) {
      return incomplete('output_check', check.findings.slice(0, 20).map((f) => {
        const d = (f as { deliverable?: unknown }).deliverable;
        return typeof d === 'string' && DELIVERABLE_ID.test(d) ? { code: f.code, deliverable: d } : { code: f.code };
      }));
    }
    return { status: 'succeeded' };
  }

  private close(current: Going, cleanupConfirmed = true): void {
    if (current.heartbeat) clearInterval(current.heartbeat);
    current.heartbeat = null;
    // Not confirmed gone: this dashboard keeps knowing it, so resuming the task stays refused until it stops.
    if (cleanupConfirmed && localTaskRuns.get(localKey(current.workspace, current.id)) === current.run.run_id) localTaskRuns.delete(localKey(current.workspace, current.id));
    if (going === current) going = null;
    for (const fn of closedListeners) {
      try { fn(current.workspace, current.id, current.run); } catch { /* a listener never blocks the release */ }
    }
    current.resolveDone();
    runEvents.emit('change', current.workspace);
    freeTaskSlot();
  }
}

// One slot with the update runs: shutdown stops a task run too, and an update run waits for one going elsewhere.
onStopTaskRun(() => TaskRunService.stopRunning());
onTaskRunElsewhere(taskRunElsewhere);
