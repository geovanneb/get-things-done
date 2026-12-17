import type { PlainMessageKey } from '../../../server/src/i18n/messages';

/**
 * The waiting line of background task runs as the page sees it (#585 part 5b, GET /api/task-queue), and the catalog
 * key that words each fixed code. The server sends ids, states, positions and codes only.
 */

export type QueueState = 'waiting' | 'starting' | 'not_started';

export interface QueueEntry { queue_id: string; task_id: string; state: QueueState; reason?: string; position: number | null; queued_at: string }

export interface TaskQueueView {
  /** Where the line is kept: this dashboard, another one still open, one that closed, or no line. */
  where: 'here' | 'elsewhere' | 'closed' | 'none';
  /** The line's state as shown: Start the line again sends it back. */
  generation: number;
  paused: boolean;
  paused_reason: string | null;
  items: QueueEntry[];
}

/** A start refused for these means another run is going: the task can wait in line instead. */
export function joinsLine(code: unknown): boolean {
  return code === 'busy' || code === 'running_elsewhere';
}

const NOT_STARTED = new Set([
  'changed', 'owned', 'status', 'rework', 'meeting', 'no_deliverables', 'bad_row', 'cancelled_rows', 'not_pending', 'fill_file',
  'no_template', 'format', 'format_mismatch', 'existing_work', 'not_found', 'stopped', 'task_busy', 'restarted', 'ran_meanwhile',
]);

/** Why a task was not started from the line; an unknown code gets the general sentence. */
export function notStartedKey(reason: string | undefined): PlainMessageKey {
  return (reason && NOT_STARTED.has(reason) ? `taskQueue.notStarted.${reason}` : 'taskQueue.notStarted.other') as PlainMessageKey;
}

const PAUSED = new Set(['sign_in', 'plan_limit', 'api_key', 'not_trusted', 'cleanup_uncertain', 'uncertain', 'account_changed', 'runner_problem', 'workspace_changed', 'windows', 'no_command', 'lease_unreadable', 'line_elsewhere']);

/** Why the line paused itself; none (the user paused it) is the plain sentence. */
export function pausedKey(reason: string | null): PlainMessageKey {
  return (reason && PAUSED.has(reason) ? `taskQueue.paused.${reason}` : 'taskQueue.paused.user') as PlainMessageKey;
}

const ERRORS = new Set(['already_queued', 'already_running', 'queue_full', 'line_elsewhere', 'not_queued', 'closing', 'unchecked', 'stale', 'queue_busy']);

/** A refusal of a change to the line, worded from its code; null for one without a known code. */
export function queueRefusalKey(code: unknown): PlainMessageKey | null {
  return typeof code === 'string' && ERRORS.has(code) ? `taskQueue.err.${code}` as PlainMessageKey : null;
}

/** Every catalog key this file can return, for the catalog check. */
export const TASK_QUEUE_KEYS: readonly string[] = [
  'taskQueue.notStarted.other', 'taskQueue.paused.user',
  ...[...NOT_STARTED].map((c) => `taskQueue.notStarted.${c}`), ...[...PAUSED].map((c) => `taskQueue.paused.${c}`), ...[...ERRORS].map((c) => `taskQueue.err.${c}`),
];
