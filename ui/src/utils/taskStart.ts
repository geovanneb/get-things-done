import type { PlainMessageKey } from '../../../server/src/i18n/messages';
import { notEligibleKey, refusalKey } from './taskRun';
import { joinsLine, queueRefusalKey, type TaskQueueView } from './taskQueue';

/**
 * Starting a task in the background from any place on the page (#585 parts 5, 5b, 6): the task page's panel, a
 * deliverable row and the board's "Start now?". One way, so all three behave the same: start from the version the
 * user saw with the account the page showed; when another run is going, wait in line instead, in the same click.
 */

export interface StartFrom {
  taskId: string;
  /** The task's `updated_at` and `file_revision` the user saw: the server starts nothing from another version. */
  seen: string;
  revision: string;
  /** The runner account the page showed (its fingerprint). */
  account: string;
  /** The kind of run the page offered: a first run, or an update after Request changes. Started as that or not at all. */
  kind: 'first' | 'rework';
}

export type StartOutcome =
  | { kind: 'started' }
  | { kind: 'queued'; position: number; line: TaskQueueView }
  | { kind: 'refused'; queue: boolean; key: PlainMessageKey | null; error: unknown };

type Post = <T>(path: string, body: Record<string, unknown>) => Promise<T>;

const code = (err: unknown): unknown => (err as { code?: unknown } | null)?.code;

export async function startOrQueue(post: Post, from: StartFrom): Promise<StartOutcome> {
  const body = { seen: from.seen, seen_revision: from.revision, account: from.account, kind: from.kind };
  try {
    await post(`/api/tasks/${encodeURIComponent(from.taskId)}/run`, body);
    return { kind: 'started' };
  } catch (err) {
    if (!joinsLine(code(err))) return { kind: 'refused', queue: false, key: refusalKey(code(err)), error: err };
  }
  try {
    const line = await post<TaskQueueView>('/api/task-queue', { task_id: from.taskId, ...body });
    const position = line.items.find((i) => i.task_id === from.taskId)?.position ?? 1;
    return { kind: 'queued', position, line };
  } catch (err) {
    const c = code(err);
    const key = queueRefusalKey(c) ?? (typeof c === 'string' ? (refusalKey(c) ?? notEligibleKey(c)) : null);
    return { kind: 'refused', queue: true, key, error: err };
  }
}

