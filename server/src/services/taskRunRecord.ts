import * as fsp from 'fs/promises';
import * as path from 'path';
import { topLevelName, workspaceEntry, writeWorkspaceFile } from '../utils/files';
import { processAlive } from './runState';

/**
 * The record of a task's background run (#585 part 5): `.situation-board/task-runs/<TASK-ID>.json`. Written before the
 * run is launched (so a crash after that still leaves a trace), kept fresh while the run or its clean-up goes, and
 * kept after it ended until the next run.
 *
 * Only the fields below, all checked on read and on write: ids, states, times, counts and fixed codes. Never a path,
 * a prompt, a command, the tool's output or its replies: those can hold the workspace's private material.
 */

export type TaskRunStatus = 'starting' | 'running' | 'ending' | 'succeeded' | 'incomplete' | 'failed' | 'cancelled';

/** Why a run did not succeed, as a fixed code the page words. */
export type TaskRunReason =
  | 'stopped' | 'shutdown' | 'timeout' | 'max_turns' | 'plan_limit' | 'sign_in' | 'api_key' | 'not_trusted'
  | 'did_not_finish' | 'cleanup_uncertain' | 'launch_failed'
  // Finished but not verified (incomplete):
  | 'not_in_review' | 'rows_changed' | 'not_complete' | 'same_file' | 'file_outside' | 'file_old' | 'no_new_log'
  | 'output_check' | 'writes_refused' | 'command_refused' | 'verify_failed'
  // A rework (update after Request changes) that is not verified:
  | 'draft_ready' | 'path_changed' | 'extra_files' | 'file_missing' | 'nothing_changed' | 'requests_changed' | 'requests_open' | 'logs_changed'
  | 'copy_lost' | 'task_changed' | 'task_edited' | 'changed_while_checking' | 'extra_log';

/** One thing the check found, per deliverable id where it has one. */
export interface TaskRunFinding { code: string; deliverable?: string }

export interface TaskRun {
  task_id: string;
  /** Random, 32 hex: Stop names it, so a late Stop never ends a newer run. */
  run_id: string;
  status: TaskRunStatus;
  started_at: string;
  ended_at: string | null;
  /** Refreshed every few seconds while the run (or its clean-up) goes: another dashboard tells a live run by it. */
  heartbeat_at: string;
  /** The process that runs it, probed (never signalled) to tell a live run after a restart. */
  pid: number | null;
  reason?: TaskRunReason;
  findings?: TaskRunFinding[];
  /** Tool calls the workspace rules refused; `refused_writes` those that would have written a file. */
  refused?: number;
  refused_writes?: number;
  turns?: number | null;
  /** The task file's revision when the result was decided: a later change makes the result an earlier one. */
  task_revision?: string;
  /** A rework (update after Request changes); absent for a first run (records from before it have none). */
  kind?: 'rework';
  /** A rework that ended: whether its kept copies of the previous version were found intact at the end. */
  kept?: boolean;
}

/** While a run is going it is refreshed this often; older than FRESH_MS, it is no longer evidence of a live run. */
export const HEARTBEAT_MS = 10_000;
export const FRESH_MS = 35_000;

const RUN_ID = /^[0-9a-f]{32}$/;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;
const STATUSES: readonly TaskRunStatus[] = ['starting', 'running', 'ending', 'succeeded', 'incomplete', 'failed', 'cancelled'];
const REASONS: readonly TaskRunReason[] = [
  'stopped', 'shutdown', 'timeout', 'max_turns', 'plan_limit', 'sign_in', 'api_key', 'not_trusted', 'did_not_finish',
  'cleanup_uncertain', 'launch_failed', 'not_in_review', 'rows_changed', 'not_complete', 'same_file', 'file_outside',
  'file_old', 'no_new_log', 'output_check', 'writes_refused', 'command_refused', 'verify_failed', 'draft_ready', 'path_changed', 'extra_files',
  'file_missing', 'nothing_changed', 'requests_changed', 'requests_open', 'logs_changed', 'copy_lost', 'task_changed', 'task_edited', 'changed_while_checking', 'extra_log',
];
const CODE = /^[a-z_]{1,40}$/;
const DELIVERABLE = /^[A-Za-z0-9_-]{1,40}$/;

export function isRunId(value: unknown): value is string {
  return typeof value === 'string' && RUN_ID.test(value);
}

/** The record's path, relative to the workspace with "/". */
export function taskRunPath(id: string): string {
  return `.situation-board/task-runs/${topLevelName(id)}.json`;
}

const count = (v: unknown): number | undefined => (Number.isInteger(v) && (v as number) >= 0 && (v as number) < 1e6 ? v as number : undefined);

/** The record as allowed, or null for anything else (an unknown field is dropped, a wrong one voids the record). */
export function cleanTaskRun(value: unknown, id: string): TaskRun | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const r = value as Record<string, unknown>;
  if (r['task_id'] !== id || !isRunId(r['run_id'])) return null;
  if (typeof r['status'] !== 'string' || !STATUSES.includes(r['status'] as TaskRunStatus)) return null;
  for (const k of ['started_at', 'heartbeat_at']) if (typeof r[k] !== 'string' || !ISO.test(r[k] as string)) return null;
  if (r['ended_at'] !== null && (typeof r['ended_at'] !== 'string' || !ISO.test(r['ended_at']))) return null;
  const pid = r['pid'] === null || r['pid'] === undefined ? null : Number.isInteger(r['pid']) && (r['pid'] as number) > 0 ? r['pid'] as number : undefined;
  if (pid === undefined) return null;
  const run: TaskRun = {
    task_id: id, run_id: r['run_id'] as string, status: r['status'] as TaskRunStatus, started_at: r['started_at'] as string,
    ended_at: r['ended_at'] as string | null, heartbeat_at: r['heartbeat_at'] as string, pid,
  };
  if (r['reason'] !== undefined) {
    if (typeof r['reason'] !== 'string' || !REASONS.includes(r['reason'] as TaskRunReason)) return null;
    run.reason = r['reason'] as TaskRunReason;
  }
  if (r['findings'] !== undefined) {
    if (!Array.isArray(r['findings'])) return null;
    run.findings = r['findings'].slice(0, 50).flatMap((f) => {
      const o = (f && typeof f === 'object' ? f : {}) as Record<string, unknown>;
      if (typeof o['code'] !== 'string' || !CODE.test(o['code'])) return [];
      const d = typeof o['deliverable'] === 'string' && DELIVERABLE.test(o['deliverable']) ? o['deliverable'] : undefined;
      return [d ? { code: o['code'], deliverable: d } : { code: o['code'] }];
    });
  }
  for (const k of ['refused', 'refused_writes'] as const) {
    const n = count(r[k]);
    if (n !== undefined) run[k] = n;
  }
  if (r['turns'] === null) run.turns = null;
  else if (count(r['turns']) !== undefined) run.turns = count(r['turns']);
  if (r['kept'] !== undefined) {
    if (typeof r['kept'] !== 'boolean') return null;
    run.kept = r['kept'];
  }
  if (r['kind'] !== undefined) {
    if (r['kind'] !== 'rework') return null;
    run.kind = 'rework';
  }
  if (r['task_revision'] !== undefined) {
    if (typeof r['task_revision'] !== 'string' || !RUN_ID.test(r['task_revision'])) return null;
    run.task_revision = r['task_revision'];
  }
  return run;
}

async function recordFile(ws: string, id: string): Promise<string> {
  return workspaceEntry(ws, path.join(ws, ...taskRunPath(id).split('/')), true);
}

/** The task's run record: none, a readable one, or one that cannot be read (never taken as "none"). */
export type TaskRunState = { state: 'none' } | { state: 'ok'; run: TaskRun } | { state: 'unreadable' };

export async function readTaskRunState(ws: string, id: string): Promise<TaskRunState> {
  const name = topLevelName(id);
  let file: string;
  try { file = await recordFile(ws, name); } catch { return { state: 'unreadable' }; }
  let text: string;
  try {
    const st = await fsp.lstat(file);
    if (!st.isFile()) return { state: 'unreadable' };
    text = await fsp.readFile(file, 'utf-8');
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT' ? { state: 'none' } : { state: 'unreadable' };
  }
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { return { state: 'unreadable' }; }
  const run = cleanTaskRun(parsed, name);
  return run ? { state: 'ok', run } : { state: 'unreadable' };
}

/** The task's last run record; null when there is none or it cannot be read as one. */
export async function readTaskRun(ws: string, id: string): Promise<TaskRun | null> {
  const s = await readTaskRunState(ws, id);
  return s.state === 'ok' ? s.run : null;
}

/** Saves the record, cleaned first: only the allowed fields ever reach the disk. */
export async function writeTaskRun(ws: string, run: TaskRun): Promise<TaskRun> {
  const clean = cleanTaskRun(run, run.task_id);
  if (!clean) throw new Error('Refusing to save a task run record that is not well formed.');
  await writeWorkspaceFile(ws, path.join(ws, ...taskRunPath(run.task_id).split('/')), `${JSON.stringify(clean, null, 2)}\n`);
  return clean;
}

/** A run that has not ended (starting, running or ending). */
export function unfinished(run: TaskRun | null): boolean {
  return run !== null && (run.status === 'starting' || run.status === 'running' || run.status === 'ending');
}

/**
 * Whether a recorded run may still be going somewhere (another dashboard, or this one before a restart): not ended, and
 * refreshed recently or its process still there. A probe only: the pid is never signalled.
 */
export function mayBeLive(run: TaskRun | null, now = Date.now()): boolean {
  if (!run || !unfinished(run)) return false;
  return now - Date.parse(run.heartbeat_at) < FRESH_MS || processAlive(run.pid) || groupAlive(run.pid);
}

/**
 * Whether anything is left in the process group the run started (its children stay in it after the main process
 * exits). A probe only (signal 0), never a signal; on Windows there are no groups to probe.
 */
export function groupAlive(pid: number | null): boolean {
  if (pid === null || pid <= 1 || process.platform === 'win32') return false;
  try { process.kill(-pid, 0); return true; } catch (err) { return (err as NodeJS.ErrnoException).code === 'EPERM'; }
}

/** The background runs this dashboard has going, by workspace and task: their run ids. */
export const localTaskRuns = new Map<string, string>();
export const localKey = (ws: string, id: string): string => `${ws}\0${topLevelName(id)}`;
