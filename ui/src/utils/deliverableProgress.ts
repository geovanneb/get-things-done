/**
 * Where each deliverable of a task is, in plain steps, from what is on disk only: the task's status, its change
 * requests, the files in its `deliverables/` folder and when its folder last changed. It never says an assistant is
 * working: the app cannot see one (it only sees files being saved), and changing the status starts nothing.
 */

export type DeliverableStep = 'not_started' | 'in_progress' | 'draft_saved' | 'complete';

/** The steps in order, as the row shows them. */
export const DELIVERABLE_STEPS: readonly DeliverableStep[] = ['not_started', 'in_progress', 'draft_saved', 'complete'];

export interface TaskWorkProgress {
  deliverable_files: Array<{ name: string; modified: string }>;
  execution_logs: number;
  last_activity_at: string;
}

export interface ProgressTask {
  status: string;
  start_date?: string | null;
  change_requests?: Array<{ requested_at: string; status: string }>;
  deliverables: Array<{ id?: string; status?: string; file_path?: string }>;
}

export interface DeliverableProgress {
  step: DeliverableStep;
  /** When the newest file seen for this deliverable was saved; null when none is. */
  file_saved_at: string | null;
  /** Marked complete, but changes were requested after it and no newer file is saved: the file is the previous version. */
  previous_version: boolean;
  /** Marked complete, but its file is not in the task's `deliverables/` folder. */
  missing_file: boolean;
}

export interface TaskProgress {
  rows: Map<string, DeliverableProgress>;
  /** Files in `deliverables/` named after no deliverable and not a finished one's: said once, for the task. */
  other_files: { count: number; saved_at: string } | null;
  /** In Progress, and none of the files the app follows (task.md, deliverables/, executions/, notes/) changed for this long (minutes); null otherwise. */
  quiet_minutes: number | null;
}

/** After this long without a change in an In Progress task, the task says so. */
export const QUIET_AFTER_MINUTES = 15;

/** Handed in (or over): an open deliverable there is not "not started", so the rows get no steps. */
const HANDED_IN = new Set(['review', 'in_review', 'approved', 'done', 'archived']);

const base = (p: string) => p.replace(/\\/g, '/').split('/').pop() ?? p;
const stem = (name: string) => name.replace(/\.[^.]+$/, '').toLowerCase();
const newest = (times: string[]) => (times.length ? times.reduce((a, b) => (b > a ? b : a)) : null);

/** Named after the deliverable: `DEL-01_…`, `DEL-01-…`, `DEL-01.…` (any case). */
function namedFor(id: string, name: string): boolean {
  const n = name.toLowerCase();
  const i = id.toLowerCase();
  return n.startsWith(`${i}_`) || n.startsWith(`${i}-`) || n.startsWith(`${i}.`);
}

/**
 * The task's progress. A file is a deliverable's when it is named after its id or is its `file_path` (the file or a
 * copy of it in another format). A file named after none is that deliverable's only when it is the task's only open
 * one and the file was saved after work on the task began; otherwise it is reported once, for the task.
 */
export function taskProgress(task: ProgressTask, progress: TaskWorkProgress, now: number): TaskProgress {
  const files = progress.deliverable_files;
  const ids = task.deliverables.map((d) => d.id).filter((id): id is string => !!id);
  const ownStems = new Set(task.deliverables.filter((d) => d.file_path).map((d) => stem(base(d.file_path!))));
  const owns = (d: ProgressTask['deliverables'][number], name: string) =>
    namedFor(d.id!, name) || (!!d.file_path && stem(base(d.file_path)) === stem(name));
  let other = files.filter((f) => !ids.some((id) => namedFor(id, f.name)) && !ownStems.has(stem(f.name)));

  const open = task.deliverables.filter((d) => d.id && d.status !== 'complete' && d.status !== 'cancelled');
  const lastRequest = newest((task.change_requests ?? []).filter((r) => r.status === 'open').map((r) => r.requested_at));
  const rows = new Map<string, DeliverableProgress>();
  const handedIn = HANDED_IN.has(task.status);

  for (const d of task.deliverables) {
    if (!d.id || d.status === 'cancelled') continue;
    let own = files.filter((f) => owns(d, f.name));
    if (d.status === 'complete') {
      const fileThere = !d.file_path || !d.file_path.replace(/\\/g, '/').includes('/deliverables/')
        || files.some((f) => f.name === base(d.file_path!));
      const newer = lastRequest ? own.filter((f) => f.modified > lastRequest) : [];
      if (lastRequest && !handedIn) {
        rows.set(d.id, {
          step: newer.length ? 'draft_saved' : 'in_progress',
          file_saved_at: newest(newer.map((f) => f.modified)),
          previous_version: !newer.length, missing_file: !fileThere,
        });
      } else {
        rows.set(d.id, { step: 'complete', file_saved_at: null, previous_version: false, missing_file: !fileThere });
      }
      continue;
    }
    if (handedIn) continue;
    if (!own.length && open.length === 1 && task.start_date) {
      const since = task.start_date;
      own = other.filter((f) => f.modified >= since);
      if (own.length) other = other.filter((f) => !own.includes(f));
    }
    const saved = newest(own.map((f) => f.modified));
    rows.set(d.id, {
      step: saved ? 'draft_saved' : task.status === 'in_progress' ? 'in_progress' : 'not_started',
      file_saved_at: saved, previous_version: false, missing_file: false,
    });
  }

  const quietMs = now - Date.parse(progress.last_activity_at);
  const quiet = task.status === 'in_progress' && Number.isFinite(quietMs) && quietMs >= QUIET_AFTER_MINUTES * 60_000
    ? Math.floor(quietMs / 60_000) : null;
  const otherAt = newest(other.map((f) => f.modified));
  return {
    rows,
    other_files: otherAt && !handedIn ? { count: other.length, saved_at: otherAt } : null,
    quiet_minutes: quiet,
  };
}
