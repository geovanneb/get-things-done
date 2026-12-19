import type { PlainMessageKey } from '../../../server/src/i18n/messages';

/**
 * A task's background run as the page sees it (#585 part 5, GET /api/tasks/:id/run), and the catalog key that words
 * each fixed code. The server sends codes, ids, counts and times only; every sentence is said here.
 */

export type TaskRunStatus = 'starting' | 'running' | 'ending' | 'succeeded' | 'incomplete' | 'failed' | 'cancelled';
export type StepKind = 'read' | 'search' | 'list' | 'write' | 'edit' | 'command' | 'skill' | 'other';

export interface TaskRunView {
  task_id: string;
  run_id: string;
  status: TaskRunStatus;
  started_at: string;
  ended_at: string | null;
  reason?: string;
  findings?: Array<{ code: string; deliverable?: string }>;
  steps?: Array<{ kind: StepKind }>;
  /** Confirmed saves of a deliverable's file seen during this run (local runs only): its id and when, nothing else. */
  saved?: Array<{ deliverable_id: string; observed_at: string }>;
  step_count?: number;
  last_step_at?: string | null;
  /** True while this dashboard runs it (Stop is offered); false for a run recorded by another dashboard. */
  local?: boolean;
  /** Ended, and the task changed since: an earlier run, not the task's state now. */
  earlier?: boolean;
  /** An update after Request changes; absent for a first run. */
  kind?: 'rework';
  /** A rework that ended: whether its kept copy of the previous version was found intact. */
  kept?: boolean;
}

export interface TaskRunState {
  draft?: boolean;
  draftOnly?: boolean;
  recovery?: 'unknown' | { state: 'partial' | 'damaged' | 'saved' | 'unchanged'; attempt: string; inventory: string };
  run: TaskRunView | null;
  eligible: { ok: boolean; code?: string; format?: string; kind?: 'first' | 'rework' };
}

/** After this long without a new step the page says so (long steps happen; it never stops a run by itself). */
export const QUIET_MS = 10 * 60 * 1000;

export function unfinished(run: TaskRunView | null): boolean {
  return run !== null && (run.status === 'starting' || run.status === 'running' || run.status === 'ending');
}

const STEP: Record<StepKind, PlainMessageKey> = {
  read: 'runSteps.reading', search: 'runSteps.searching', list: 'runSteps.listing', write: 'runSteps.writing',
  edit: 'runSteps.editing', command: 'runSteps.running', skill: 'runSteps.using', other: 'runSteps.working',
};

/** The verb for a step's kind ("Reading", "Writing", …); an unknown kind is "Working". */
export function stepKey(kind: string): PlainMessageKey {
  return STEP[kind as StepKind] ?? 'runSteps.working';
}

const NOT_ELIGIBLE = new Set([
  'windows', 'not_found', 'status', 'rework', 'meeting', 'no_deliverables', 'bad_row', 'cancelled_rows', 'not_pending',
  'fill_file', 'no_template', 'format', 'format_mismatch', 'existing_work', 'no_command', 'owned', 'running_elsewhere',
  'rework_shape', 'rework_requests', 'rework_file', 'rework_logs',
]);

/** Why the task cannot run in the background now; an unknown code gets the general sentence. */
export function notEligibleKey(code: string | undefined): PlainMessageKey {
  return (code && NOT_ELIGIBLE.has(code) ? `taskRun.no.${code}` : 'taskRun.no.other') as PlainMessageKey;
}

const FAILED = new Set(['shutdown', 'timeout', 'max_turns', 'plan_limit', 'sign_in', 'api_key', 'not_trusted', 'did_not_finish', 'cleanup_uncertain', 'launch_failed']);
const INCOMPLETE = new Set(['not_in_review', 'rows_changed', 'not_complete', 'same_file', 'file_outside', 'file_old', 'no_new_log', 'output_check', 'writes_refused', 'command_refused', 'verify_failed',
  'path_changed', 'extra_files', 'file_missing', 'nothing_changed', 'requests_changed', 'requests_open', 'logs_changed', 'copy_lost', 'task_changed', 'task_edited', 'changed_while_checking', 'extra_log']);

/** How a run ended, from its status and reason code. */
export function reasonKey(status: TaskRunStatus, reason: string | undefined): PlainMessageKey {
  if (status === 'cancelled') return 'taskRun.end.stopped';
  if (reason && FAILED.has(reason)) return `taskRun.end.${reason}` as PlainMessageKey;
  if (reason && INCOMPLETE.has(reason)) return `taskRun.incomplete.${reason}` as PlainMessageKey;
  return status === 'incomplete' ? 'taskRun.incomplete.other' : 'taskRun.end.did_not_finish';
}

const START_ERRORS = new Set(['busy', 'changed', 'account_changed', 'workspace_changed', 'stopped', 'running_elsewhere', 'unchecked', 'not_going', 'lease_unreadable', 'already_queued', 'kind_changed', 'backup_failed']);

/** A start or stop refusal, worded from its code; null for one without a known code (the server's own words then). */
export function refusalKey(code: unknown): PlainMessageKey | null {
  return typeof code === 'string' && START_ERRORS.has(code) ? `taskRun.err.${code}` as PlainMessageKey : null;
}

/** Every catalog key this file can return, for the catalog check. */
export const TASK_RUN_KEYS: readonly string[] = [
  ...Object.values(STEP), 'taskRun.succeeded', 'taskRun.reworkSucceeded', 'taskRun.update', 'taskRun.updateHint', 'taskRun.keptCopy', 'taskRun.keptLost', 'taskRun.end.stopped', 'taskRun.incomplete.other', 'taskRun.no.other',
  ...[...START_ERRORS].map((c) => `taskRun.err.${c}`), ...[...NOT_ELIGIBLE].map((c) => `taskRun.no.${c}`), ...[...FAILED].map((c) => `taskRun.end.${c}`), ...[...INCOMPLETE].map((c) => `taskRun.incomplete.${c}`),
];
