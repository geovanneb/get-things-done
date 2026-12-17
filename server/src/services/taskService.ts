import { mapLimit } from '../utils/mapLimit';
import { deleteAttachment, safeFileName, saveAttachment, topLevelName, workspaceEntry, workspaceFolder, withOfficeCheck, FolderFile } from '../utils/files';
import * as path from 'path';
import * as fsp from 'fs/promises';
import { createHash } from 'crypto';
import { parseMarkdown } from '../utils/markdown';
import { Task, TaskStatus, Priority } from '../types';
import { DONE_STATUSES } from './taskStatus';
import { BOARD_COLUMN_ID } from './boardColumns';
import { atomicCreate } from '../utils/atomicWrite';
import { FileService } from './fileService';
import { WorkspaceService } from './workspace';
import { reserveIds, reservedSequence } from './idReservations';
import { lock, unlock } from '../utils/fileLock';
import { StakeholderService } from './stakeholderService';
import { requireList, requireText, textList, textOf } from '../utils/loose';
import { readOwner, removeOwner, writeOwner, type OwnerState, type OwnerTool, type TaskOwner } from './taskOwner';
import { localKey, localTaskRuns, mayBeLive, readTaskRunState, taskRunPath } from './taskRunRecord';

const fileService = new FileService();

/**
 * A task's deliverables with any `file_path` inside its own active folder pointed at the same file in its archive
 * folder. Paths anywhere else (shared files elsewhere in the workspace) are left as they are.
 */
function inArchive<T>(deliverables: T, id: string): T {
  if (!Array.isArray(deliverables)) return deliverables;
  const from = `tasks/active/${id}/`;
  return deliverables.map((d: unknown) => {
    if (!d || typeof d !== 'object') return d;
    const filePath = (d as { file_path?: unknown }).file_path;
    if (typeof filePath !== 'string') return d;
    const normal = filePath.replace(/\\/g, '/');
    return normal.startsWith(from) ? { ...d, file_path: `tasks/archive/${id}/${normal.slice(from.length)}` } : d;
  }) as T;
}

/**
 * Optional fields from `.schemas/task.schema.json` that `createTask` used to omit: it builds the task
 * field by field, so a field not handled there or listed here is dropped on create (update keeps it).
 */
const OPTIONAL_CREATE_FIELDS = ['slug', 'task_type', 'contexts', 'preferred_agent', 'confidentiality', 'review_date', 'estimated_hours'] as const;
/** Server-owned fields an ordinary task save cannot change. */
const SERVER_FIELDS = [
  'type', 'schema_version', 'created_at', 'routine_ref', 'routine_occurrence',
  'meeting_action', 'meeting_action_source', 'change_requests', 'waiting',
] as const;

/** What the task's folder shows of the work so far (see TaskService.workProgress). */
export interface TaskWorkProgress {
  /** Files in `deliverables/`, newest first: name and when last written. */
  deliverable_files: Array<{ name: string; modified: string }>;
  execution_logs: number;
  /** When task.md or a file in deliverables/, executions/ or notes/ last changed. */
  last_activity_at: string;
}

/**
 * What a task waits for (#82): one record, set and resolved with its own actions, never by an ordinary save. Independent
 * of the status: a task can wait on someone's input while other work on it continues. The follow-up date is the user's
 * reminder to chase, separate from the task's due date.
 */
export interface Waiting {
  for: string;
  /** A stakeholder or group, or a free-text party (someone who is not a stakeholder); null when not said. */
  party: { ref: string } | { name: string } | null;
  /** The day the waiting started (YYYY-MM-DD). */
  since: string;
  follow_up?: string;
  set_at: string;
}

const MAX_WAITING_TEXT = 500;
const MAX_PARTY_NAME = 200;
const STAKEHOLDER_REF = /^(STK|GRP)-\d{4}$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
export const isDay = (v: unknown): v is string => typeof v === 'string' && DAY.test(v) && !Number.isNaN(Date.parse(`${v}T00:00:00Z`)) && new Date(`${v}T00:00:00Z`).toISOString().startsWith(v);
const localToday = (): string => { const n = new Date(); return `${n.getFullYear()}-${String(n.getMonth() + 1).padStart(2, '0')}-${String(n.getDate()).padStart(2, '0')}`; };

/**
 * Feedback the executive gave on a task in review, with Request changes (#79): dated, kept in task.md, never in the
 * body. `open` until the agent that reworks the task marks it `addressed`. Written by the dashboard and agents only;
 * an ordinary task save never changes it.
 */
export interface ChangeRequest {
  id: string;
  requested_at: string;
  feedback: string;
  status: 'open' | 'addressed';
  addressed_at?: string;
  /** The dashboard's id for the submission, so sending it twice records it once. */
  request_id: string;
}

const MAX_FEEDBACK = 4000;
const REQUEST_ID = /^[A-Za-z0-9-]{8,64}$/;
const IN_REVIEW: TaskStatus[] = ['in_review', 'review'];
const TASK_LOCK_WAIT_MS = 5000;

function httpError(status: number, message: string): Error {
  return Object.assign(new Error(message), { statusCode: status });
}

/**
 * Tasks whose launch has not settled yet, in this dashboard: task id → the run's owner_id. A launch is dispatched once;
 * its run is not released while it may still open a window.
 */
const dispatching = new Map<string, string>();

/** A short hash of a task file's bytes: its revision. */
function revisionOf(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex').slice(0, 32);
}

/** The task file read once: what it says, and the revision of those very bytes. */
async function readTaskFile(file: string): Promise<{ data: Task; content: string; revision: string }> {
  const bytes = await fsp.readFile(file);
  const parsed = parseMarkdown(bytes.toString('utf-8'));
  return { data: parsed.data as Task, content: parsed.content.trim(), revision: revisionOf(bytes) };
}

/** Refuses a dashboard change while the task has an owner record, or one that cannot be read (#585). */
function refuseOwned(state: OwnerState): void {
  if (state.state === 'owned') {
    throw Object.assign(httpError(409, 'An assistant was asked to work on this task, so changes here are paused to protect its work.'), { details: { code: 'task_owned', owner: state.owner } });
  }
  if (state.state === 'unreadable') {
    throw Object.assign(httpError(409, "Changes to this task are paused: the record of who is working on it cannot be read. Once no assistant is working on the task, repair or remove the file named on the task page."), { details: { code: 'task_owned', unreadable: state.file } });
  }
}

const STATUSES: readonly TaskStatus[] = ['backlog', 'ready', 'in_progress', 'blocked', 'review', 'in_review', 'approved', 'done', 'archived'];
const PRIORITIES: readonly Priority[] = ['critical', 'high', 'medium', 'low'];
const TASK_TEXT_FIELDS = ['title', 'description', 'objective', 'body', 'template_ref', 'agent_ref', 'due_date', 'start_date', 'done_date'] as const;
const TASK_LIST_FIELDS = ['tags', 'skills', 'deliverables', 'dependencies', 'stakeholders'] as const;

/**
 * A save from the dashboard or a script: the fields every screen reads must have the type they are read as, and a
 * status or priority must be one the board knows, or the task would be saved and then shown nowhere.
 */
function checkTaskInput(data: Record<string, unknown>): void {
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw httpError(400, 'Send a task as a JSON object.');
  requireText(data, TASK_TEXT_FIELDS);
  requireList(data, TASK_LIST_FIELDS);
  const { status, priority } = data;
  if (status !== undefined && status !== null && !(STATUSES as readonly unknown[]).includes(status)) throw httpError(400, `Invalid status: use one of ${STATUSES.join(', ')}.`);
  if (priority !== undefined && priority !== null && !(PRIORITIES as readonly unknown[]).includes(priority)) throw httpError(400, `Invalid priority: use one of ${PRIORITIES.join(', ')}.`);
  checkFillFiles(data);
}

/**
 * A deliverable answered in one of the task's own files (`fill_file`) has no output template: it is a filled-in
 * copy of that file, so its format is the file's type. The file is often picked before it is uploaded, and uploads
 * are renamed ("Q&A sheet.xlsx" is saved as "Q_A_sheet.xlsx"), so the name is stored the way the upload saves it.
 */
function checkFillFiles(data: Record<string, unknown>): void {
  const list = data['deliverables'];
  if (!Array.isArray(list)) return;
  data['deliverables'] = list.map((d: unknown) => {
    if (!d || typeof d !== 'object' || !('fill_file' in d)) return d;
    const { fill_file: raw, template_ref: _template, ...item } = d as Record<string, unknown>;
    // null clears it (the deliverable goes back to an output template).
    if (raw === null) return _template === undefined ? item : { ...item, template_ref: _template };
    const id = typeof item['id'] === 'string' ? item['id'] : 'A deliverable';
    if (typeof raw !== 'string' || !raw.trim()) throw httpError(400, `${id}: pick the attached file to answer in.`);
    let name = '';
    try { name = topLevelName(safeFileName(raw)); } catch { /* refused below */ }
    const ext = path.extname(name).slice(1).toLowerCase();
    if (!name || name.startsWith('.') || name.toLowerCase() === 'task.md' || !/^[a-z0-9]{1,10}$/.test(ext)) {
      throw httpError(400, `${id}: ${raw} cannot be answered in. Pick a file with a type, such as .xlsx or .docx.`);
    }
    return { ...item, fill_file: name, format: ext };
  });
}

/**
 * A task as every screen reads it, whatever the file held. task.md is also written by hand and by agents:
 * `tags: urgent` is one tag, `stakeholders: [STK-0001]` names a person, `title: 2026` is a title. One loose file
 * used to stop the Board, Situation, Insights or the workspace check for every task.
 */
function readable(read: Task, id: string, content: string, filePath: string): Task {
  const data = withTextDates(read);
  const raw = data as Record<string, unknown>;
  const listed = Array.isArray(raw['stakeholders']) ? raw['stakeholders'] as unknown[] : [];
  const stakeholders = listed
    .map((s) => (typeof s === 'string' ? { ref: s } : s))
    .filter((s): s is { ref: string; role?: string; key?: boolean } => !!s && typeof s === 'object' && typeof (s as { ref?: unknown }).ref === 'string' && !!(s as { ref: string }).ref);
  const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : typeof value === 'string' && value.trim() ? [value] : []);
  return {
    ...data,
    id,
    title: textOf(raw['title']).trim() || 'Untitled task',
    body: content || undefined,
    tags: textList(raw['tags']),
    stakeholders,
    stakeholder_refs: stakeholders.length > 0 ? stakeholders.map((s) => s.ref) : textList(raw['stakeholder_refs']),
    skills: textList(raw['skills']),
    deliverables: list(raw['deliverables']) as Task['deliverables'],
    dependencies: textList(raw['dependencies']),
    path: filePath,
  };
}

/** A timestamp is also the optimistic version: rapid writes and a backwards clock must advance it. */
/**
 * A timestamp as the server writes it. YAML reads an unquoted `updated_at: 2026-11-08T09:30:00Z` (as an agent or a
 * person may write it) as a date, not text: without this, every version check would compare text with a date and
 * refuse the task forever.
 */
export function stampText(value: unknown): unknown {
  return value instanceof Date && !Number.isNaN(value.getTime()) ? value.toISOString() : value;
}

/** A date-only field (YYYY-MM-DD) as text, also when YAML read it as a date. */
function dayText(value: unknown): unknown {
  return value instanceof Date && !Number.isNaN(value.getTime()) ? value.toISOString().slice(0, 10) : value;
}

/** The fields a task's version checks and screens rely on, as text whatever the YAML held. */
function withTextDates<T>(data: T): T {
  const raw = { ...(data as Record<string, unknown>) };
  for (const key of ['created_at', 'updated_at', 'start_date', 'done_date']) if (key in raw) raw[key] = stampText(raw[key]);
  // An unquoted `due_date: 2026-11-20` is a YAML date (UTC midnight): as a date it broke validation and was saved back
  // as a timestamp. One an earlier save already wrote as `2026-11-20T00:00:00.000Z` reads as its day again too.
  if ('due_date' in raw) raw['due_date'] = dayText(raw['due_date']);
  const waiting = raw['waiting'];
  if (waiting && typeof waiting === 'object' && !Array.isArray(waiting)) {
    const w = { ...(waiting as Record<string, unknown>) };
    for (const key of ['since', 'follow_up']) if (key in w) w[key] = dayText(w[key]);
    raw['waiting'] = w;
  }
  return raw as T;
}

function nextUpdatedAt(previous: unknown): string {
  const text = stampText(previous);
  const before = typeof text === 'string' ? Date.parse(text) : NaN;
  return new Date(Math.max(Date.now(), Number.isFinite(before) ? before + 1 : 0)).toISOString();
}

/** The change requests a task holds, as written; anything that is not one is left out of the count but never dropped. */
function changeRequestsOf(task: Record<string, unknown>): unknown[] {
  if (task['change_requests'] === undefined) return [];
  if (!Array.isArray(task['change_requests'])) throw httpError(409, "The task's change_requests must be a list. Repair task.md before requesting more changes.");
  return task['change_requests'] as unknown[];
}

/** Which version of a meeting record a task was made from, and which original action item it stands for. */
export interface MeetingActionSource { update_id: string; record_id: string; revision: string; root_index: number }
const workspaceService = new WorkspaceService();

/**
 * `board_column` (optional) is the board column a task was dropped in, for columns that share a status (see
 * boardColumns.ts). Request bodies are not typed at runtime: only a well-formed column id is written, and `null`
 * on update removes the field. The status stays the source of truth; the board ignores a column that no longer fits.
 */
function checkBoardColumn(value: unknown, allowNull: boolean): void {
  if (value === undefined || (allowNull && value === null)) return;
  if (typeof value !== 'string' || !BOARD_COLUMN_ID.test(value)) {
    throw Object.assign(new Error('Invalid board_column: use a board column id such as in_progress'), { statusCode: 400 });
  }
}

interface TaskFilters {
  status?: TaskStatus;
  priority?: Priority;
  tags?: string[];
  stakeholder_ref?: string;
  search?: string;
}

/**
 * Record when a task actually started and finished.
 *
 * Without these, everything downstream has to guess: Insights can only fall
 * back to `updated_at`, which means "last edited", not "finished". This is the
 * one choke point every status change from the UI passes through, so it is
 * where the real timestamps get written.
 *
 * An agent editing `task.md` directly bypasses this, which is why the workspace
 * rules also ask it to write `start_date` itself.
 */
function stampStatusDates(previousStatus: TaskStatus, updated: Task, now: string): void {
  const wasDone = DONE_STATUSES.has(previousStatus);
  const isNowDone = DONE_STATUSES.has(updated.status);

  if (isNowDone && (!wasDone || !updated.done_date)) {
    // Completing a task always records now. A done_date left over from an
    // earlier completion (e.g. the task was reopened by editing task.md, which
    // bypasses this function) is not when the task finished this time.
    updated.done_date = now;
  } else if (!isNowDone && updated.status !== 'archived' && updated.done_date) {
    // Reopened, here or earlier on disk — the old completion date is no longer
    // true. Archiving is filing, not undoing, so it keeps its completion date.
    delete updated.done_date;
  }

  if (!updated.start_date && (updated.status === 'in_progress' || isNowDone)) {
    updated.start_date = now;
  }
}

export class TaskService {
  private getActiveDir(): string {
    return path.join(workspaceService.getWorkspacePath(), 'tasks', 'active');
  }

  private getArchiveDir(): string {
    return path.join(workspaceService.getWorkspacePath(), 'tasks', 'archive');
  }

  /**
   * The active tasks. Only reads: a missing `tasks/active/` is an empty list, never created here (a GET writes nothing).
   * Anything else wrong with it (a file in its place, no access) fails as before, never as an empty board.
   */
  async listTasks(filters?: TaskFilters): Promise<Task[]> {
    return this.readTaskFolders(this.getActiveDir(), filters);
  }

  /** The task, active or archived, that was made from this meeting action item, if any. */
  async findByMeetingAction(meetingAction: string): Promise<Task | null> {
    const all = [...await this.listTasks().catch(() => []), ...await this.listArchivedTasks().catch(() => [])];
    return all.find((t) => (t as Record<string, unknown>)['meeting_action'] === meetingAction) ?? null;
  }

  /** Tasks filed away under `tasks/archive/`. The board never shows these; Insights counts them. */
  async listArchivedTasks(): Promise<Task[]> {
    return (await this.readTaskFolders(this.getArchiveDir())).map((t) => ({ ...t, deliverables: inArchive(t.deliverables, t.id) }));
  }

  /**
   * Active task files that cannot be parsed (e.g. a duplicated YAML key). The board skips them,
   * so validation reports them instead of letting the task disappear without a trace.
   */
  async listUnreadableTaskFiles(): Promise<{ path: string; error: string }[]> {
    const dir = await workspaceEntry(workspaceService.getWorkspacePath(), this.getActiveDir(), true);
    const entries = await fsp.readdir(dir, { withFileTypes: true }).catch(() => []);
    const unreadable: { path: string; error: string }[] = [];

    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const taskFile = path.join(dir, entry.name, 'task.md');
      try {
        const stat = await fsp.lstat(taskFile).catch(() => null);
        if (!stat) continue;
        if (!stat.isFile()) throw new Error('Expected a regular task.md file.');
        await fileService.readMarkdown<Task>(taskFile);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        unreadable.push({ path: taskFile, error: (message.split('\n')[0] ?? message).replace(/:\s*$/, '') });
      }
    }
    return unreadable;
  }

  private async readTaskFolders(dir: string, filters?: TaskFilters): Promise<Task[]> {
    await workspaceEntry(workspaceService.getWorkspacePath(), dir, true);
    // A missing folder holds no tasks; one that cannot be read (no access, not a folder) fails, never as an empty list.
    const entries = await fsp.readdir(dir, { withFileTypes: true }).catch((err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') return [];
      throw err;
    });
    // Read a bounded number at once, keeping directory order for tasks with equal priority.
    const tasks = await mapLimit(entries.filter((entry) => entry.isDirectory()), 8, async (entry) => {
      const taskFile = path.join(dir, entry.name, 'task.md');
      try {
        if (!(await fsp.lstat(taskFile)).isFile()) return null;
        const { data: read, content } = await fileService.readMarkdown<Task>(taskFile);
        const task = readable(read, textOf((read as Record<string, unknown>)['id']) || entry.name, content, taskFile);

        if (filters) {
          if (filters.status && task.status !== filters.status) return null;
          if (filters.priority && task.priority !== filters.priority) return null;
          if (filters.tags && filters.tags.length > 0) {
            const hasTag = filters.tags.some((t) => task.tags.includes(t));
            if (!hasTag) return null;
          }
          if (filters.stakeholder_ref && !task.stakeholder_refs.includes(filters.stakeholder_ref)) return null;
          if (filters.search) {
            const q = filters.search.toLowerCase();
            const matches =
              task.title?.toLowerCase().includes(q) ||
              textOf(task.description).toLowerCase().includes(q) ||
              textOf(task.objective).toLowerCase().includes(q) ||
              task.body?.toLowerCase().includes(q);
            if (!matches) return null;
          }
        }

        return task;
      } catch {
        return null; // Validation reports malformed files separately.
      }
    });

    const priorityOrder: Record<Priority, number> = { critical: 0, high: 1, medium: 2, low: 3 };
    return tasks.filter((task): task is Task => task !== null).sort((a, b) => {
      return (priorityOrder[a.priority] ?? 4) - (priorityOrder[b.priority] ?? 4);
    });
  }

  async getTask(id: string): Promise<Task> {
    const taskFile = await workspaceEntry(workspaceService.getWorkspacePath(), path.join(this.getActiveDir(), topLevelName(id), 'task.md'), true);

    const buildTask = (read: Task, content: string, filePath: string): Task => readable(read, id, content, filePath);

    if (!(await fileService.exists(taskFile))) {
      const archiveFile = await workspaceEntry(workspaceService.getWorkspacePath(), path.join(this.getArchiveDir(), topLevelName(id), 'task.md'), true);
      if (!(await fileService.exists(archiveFile))) {
        throw new Error(`Task not found: ${id}`);
      }
      const { data, content } = await fileService.readMarkdown<Task>(archiveFile);
      // Archived before archiving moved the paths too: shown where the files are now. Read-only, nothing is written.
      return buildTask({ ...data, deliverables: inArchive(data.deliverables, id) } as Task, content, archiveFile);
    }

    // One read for the task and its revision: they always describe the same bytes.
    const { data, content, revision } = await readTaskFile(taskFile);
    return { ...buildTask(data, content, taskFile), file_revision: revision };
  }

  private async generateSlashCommand(): Promise<void> {
    const ws = workspaceService.getWorkspacePath();
    const commandsDir = path.join(ws, '.claude', 'commands');
    const commandFile = path.join(commandsDir, 'gtd-task.md');
    // The optional fallback must never write through a linked commands folder or fail an already saved task.
    if (!await workspaceEntry(ws, commandFile, true).catch(() => null) || await fileService.exists(commandFile)) return;
    const content = `---
description: Execute a task by ID (e.g. /gtd-task TASK-2026-0001)
---

Read and execute the task defined in: tasks/active/$ARGUMENTS/task.md

Follow all instructions in CLAUDE.md. Load the task file first, then load all referenced stakeholder files, the output template, and context notes. Load any files attached directly to the task folder.

Produce the deliverable as specified by the task's output template. When you start working, update the task status to \`in_progress\` and set \`preferred_agent\` to the agent doing the work, so the board can show who is on it. When complete, save the deliverable to the task's deliverables folder and update the task status to \`in_review\`. Never set the task status to \`done\` — only the user does that manually.

If the executive comes back with feedback on a task that is already \`in_review\`, set the status back to \`in_progress\` as your very first action, before editing anything, then back to \`in_review\` once the fix is saved. This applies to every correction, however small.
`;
    try {
      await fileService.ensureDir(commandsDir);
      await workspaceEntry(ws, commandsDir);
      await atomicCreate(commandFile, content, null);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') console.warn('Could not create the optional task command', err);
    }
  }

  /**
   * `origin` is for the server only, never a request body. `meeting_action` names the meeting action item the task
   * was made from, so a retry finds this task instead of creating a second one; `source` is the version of the record
   * it was made from and the original item's place, so a later correction can be compared with what the task saw.
   */
  async createTask(data: Partial<Task>, origin?: { meeting_action: string; source?: MeetingActionSource }): Promise<Task> {
    const rawData = data as Record<string, unknown>;
    checkTaskInput(rawData);
    // Set by routines, so a scheduled occurrence never produces a second task. Request bodies are not
    // typed at runtime: only well-formed pairs are kept, as the task schema requires.
    const routineRef = rawData['routine_ref'];
    const occurrence = rawData['routine_occurrence'];
    if (routineRef !== undefined || occurrence !== undefined) {
      if (typeof routineRef !== 'string' || !/^RT-\d{4}$/.test(routineRef)
        || typeof occurrence !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(occurrence)) {
        throw Object.assign(new Error('Invalid routine_ref/routine_occurrence: set both, as RT-NNNN and YYYY-MM-DDTHH:MM'), { statusCode: 400 });
      }
    }
    checkBoardColumn(rawData['board_column'], false);
    const id = await this.generateTaskId();
    const now = new Date().toISOString();
    const taskDir = path.join(this.getActiveDir(), topLevelName(id));

    await fileService.ensureDir(taskDir);
    await fileService.ensureDir(path.join(taskDir, 'attachments'));
    await fileService.ensureDir(path.join(taskDir, 'deliverables'));
    await fileService.ensureDir(path.join(taskDir, 'executions'));
    await fileService.ensureDir(path.join(taskDir, 'notes'));

    const incomingStakeholders = Array.isArray(rawData['stakeholders'])
      ? (rawData['stakeholders'] as { ref: string; role: string; key?: boolean }[]).filter((x) => !!x && typeof x === 'object' && typeof x.ref === 'string')
      : [];

    const task: Task = {
      id,
      title: data.title || 'Untitled Task',
      status: data.status || 'backlog',
      priority: data.priority || 'medium',
      due_date: data.due_date ?? undefined,
      start_date: data.start_date ?? undefined,
      done_date: data.done_date ?? undefined,
      tags: data.tags || [],
      stakeholders: incomingStakeholders,
      stakeholder_refs: incomingStakeholders.map((s) => s.ref).filter(Boolean),
      template_ref: data.template_ref ?? undefined,
      agent_ref: data.agent_ref ?? undefined,
      skills: data.skills || [],
      description: data.description ?? undefined,
      objective: data.objective ?? undefined,
      deliverables: data.deliverables || [],
      dependencies: data.dependencies || [],
      created_at: now,
      updated_at: now,
    };
    for (const key of OPTIONAL_CREATE_FIELDS) {
      if (rawData[key] !== undefined && rawData[key] !== null) task[key] = rawData[key];
    }
    if (typeof rawData['board_column'] === 'string') task.board_column = rawData['board_column'];
    if (routineRef !== undefined) {
      task['routine_ref'] = routineRef;
      task['routine_occurrence'] = occurrence;
    }
    if (origin) task['meeting_action'] = origin.meeting_action;
    if (origin?.source) task['meeting_action_source'] = origin.source;

    const { path: _path, body: _body, ...fields } = task;
    // .schemas/task.schema.json requires schema_version and type; write them like every other
    // workspace file so tasks created from the board validate against the workspace schema.
    const frontmatter = { schema_version: '1.0', type: 'task', ...fields };
    const content = typeof data.body === 'string' ? data.body : (data.description || '');
    await fileService.writeMarkdown(path.join(taskDir, 'task.md'), frontmatter as Record<string, unknown>, content);
    const created = { ...task, path: path.join(taskDir, 'task.md') };
    await this.generateSlashCommand();
    return created;
  }

  /** One writer at a time per task, across dashboards: a save and a change request never lose each other's write. */
  private async withTaskLock<T>(id: string, operation: () => Promise<T>, requireTask = true, allowOwned = false): Promise<T> {
    // Outside the task's own folder, which archiving moves: a write and an archive or delete wait for each other.
    const ws = workspaceService.getWorkspacePath();
    const name = topLevelName(id);
    const locks = await workspaceEntry(ws, path.join(ws, '.situation-board', 'task-locks'), true);
    await fileService.ensureDir(locks);
    const lockFile = await workspaceEntry(ws, path.join(locks, `${name}.lock`), true);
    // A busy lock is not a newer version: the dashboard tells it apart by its code and keeps the user's draft.
    const held = await lock(lockFile, TASK_LOCK_WAIT_MS, () => Object.assign(httpError(409, 'The task is being saved elsewhere; try again in a moment.'), { details: { code: 'task_busy' } }));
    try {
      // Checked under the lock: a task archived or deleted a moment ago is never written back into tasks/active.
      await workspaceEntry(ws, path.join(this.getActiveDir(), name, 'task.md'), true);
      if (requireTask && !(await fileService.exists(path.join(this.getActiveDir(), name, 'task.md')))) throw httpError(404, `Task not found: ${id}`);
      // An assistant asked from the dashboard to work on the task (#585): nothing the dashboard does overwrites its work.
      if (!allowOwned) refuseOwned(await readOwner(ws, name));
      return await operation();
    } finally {
      await unlock(held);
    }
  }

  /**
   * Request changes on a task in review (#79): records the dated feedback and moves the task back to rework, in one
   * write under the task's lock. Never starts an agent, never touches the body, keeps the start date. Refused (409) when
   * the task is not in review or changed since the user saw it (`seen_updated_at`). The same `request_id` twice records
   * it once and answers with the first.
   */
  async requestChanges(id: string, input: unknown): Promise<{ task: Task; request: ChangeRequest; created: boolean }> {
    const b = input && typeof input === 'object' ? input as Record<string, unknown> : {};
    const feedback = typeof b['feedback'] === 'string' ? b['feedback'].trim() : '';
    if (!feedback) throw httpError(400, 'Write what should change.');
    if (feedback.length > MAX_FEEDBACK) throw httpError(400, `Keep the feedback under ${MAX_FEEDBACK} characters.`);
    const requestId = b['request_id'];
    if (typeof requestId !== 'string' || !REQUEST_ID.test(requestId)) throw httpError(400, 'Invalid request id.');
    const seen = b['seen_updated_at'];
    if (typeof seen !== 'string') throw httpError(400, 'Say which version of the task you reviewed.');

    return this.withTaskLock(id, async () => {
      const taskFile = path.join(this.getActiveDir(), topLevelName(id), 'task.md');
      const { data, content } = await fileService.readMarkdown<Task>(taskFile);
      const existing = data as Task & Record<string, unknown>;
      const requests = changeRequestsOf(existing);
      const again = requests.find((r) => r && typeof r === 'object' && (r as ChangeRequest).request_id === requestId) as ChangeRequest | undefined;
      if (again) return { task: { ...(await this.getTask(id)) }, request: again, created: false };
      if (!IN_REVIEW.includes(existing.status)) throw httpError(409, 'Changes can be requested only on a task in review.');
      if (stampText(existing.updated_at) !== seen) throw httpError(409, 'The task changed since you opened it. Read it again, then request the changes.');

      const now = nextUpdatedAt(existing.updated_at);
      const numbers = requests.map((r) => Number(/^CR-(\d+)$/.exec(String((r as ChangeRequest | null)?.id ?? ''))?.[1] ?? 0));
      const request: ChangeRequest = {
        id: `CR-${String(Math.max(0, ...numbers) + 1).padStart(2, '0')}`,
        requested_at: now,
        feedback,
        status: 'open',
        request_id: requestId,
      };
      const updated = { ...existing, status: 'in_progress' as TaskStatus, change_requests: [...requests, request], updated_at: now } as Task;
      stampStatusDates(existing.status, updated, now);
      const { path: _path, body: _body, ...frontmatter } = updated;
      await fileService.writeMarkdown(taskFile, frontmatter as Record<string, unknown>, content);
      await this.generateSlashCommand();
      return { task: { ...updated, body: content || undefined, path: taskFile }, request, created: true };
    });
  }

  /**
   * Sets what the task waits for (#82), replacing an earlier record. Under the task's lock; refused (409) when the task
   * changed since the user saw it. The status is left as it is.
   */
  async setWaiting(id: string, input: unknown): Promise<Task> {
    const b = input && typeof input === 'object' ? input as Record<string, unknown> : {};
    const w = b['waiting'] && typeof b['waiting'] === 'object' ? b['waiting'] as Record<string, unknown> : {};
    const what = typeof w['for'] === 'string' ? w['for'].trim() : '';
    if (!what) throw httpError(400, 'Say what the task is waiting for.');
    if (what.length > MAX_WAITING_TEXT) throw httpError(400, `Keep it under ${MAX_WAITING_TEXT} characters.`);
    const rawParty = w['party'] && typeof w['party'] === 'object' ? w['party'] as Record<string, unknown> : null;
    let party: Waiting['party'] = null;
    if (rawParty && typeof rawParty['ref'] === 'string' && rawParty['ref']) {
      if (!STAKEHOLDER_REF.test(rawParty['ref'])) throw httpError(400, 'Invalid stakeholder.');
      // A party that is not on file would show as a bare id: refused, so the user picks one or types a name.
      const onFile = await new StakeholderService().getStakeholder(rawParty['ref']).then(() => true, () => false);
      if (!onFile) throw httpError(400, 'That stakeholder does not exist. Pick one from the list, or type a name.');
      party = { ref: rawParty['ref'] };
    } else if (rawParty && typeof rawParty['name'] === 'string' && rawParty['name'].trim()) {
      const name = rawParty['name'].trim();
      if (name.length > MAX_PARTY_NAME) throw httpError(400, `Keep the name under ${MAX_PARTY_NAME} characters.`);
      party = { name };
    }
    const since = w['since'] === undefined || w['since'] === '' ? localToday() : w['since'];
    if (!isDay(since)) throw httpError(400, 'The since date must be a date.');
    if (since > localToday()) throw httpError(400, 'The since date cannot be in the future.');
    const followUp = w['follow_up'] === undefined || w['follow_up'] === '' || w['follow_up'] === null ? undefined : w['follow_up'];
    if (followUp !== undefined && !isDay(followUp)) throw httpError(400, 'The follow-up date must be a date.');
    if (followUp !== undefined && followUp < since) throw httpError(400, 'The follow-up date cannot be before the since date.');
    const waiting: Waiting = { for: what, party, since, ...(followUp ? { follow_up: followUp } : {}), set_at: new Date().toISOString() };
    return this.writeServerField(id, b['seen_updated_at'], { waiting });
  }

  /** Resolves the waiting (#82): the record goes, the task stays as it is. */
  async resolveWaiting(id: string, input: unknown): Promise<Task> {
    const b = input && typeof input === 'object' ? input as Record<string, unknown> : {};
    return this.writeServerField(id, b['seen_updated_at'], { waiting: undefined });
  }

  /** One server-owned field changed under the task's lock, after a stale-view check; nothing else is touched. */
  private async writeServerField(id: string, seen: unknown, change: Record<string, unknown>): Promise<Task> {
    if (typeof seen !== 'string') throw httpError(400, 'Say which version of the task you saw.');
    return this.withTaskLock(id, async () => {
      const taskFile = path.join(this.getActiveDir(), topLevelName(id), 'task.md');
      const { data, content } = await fileService.readMarkdown<Task>(taskFile);
      if (stampText(data.updated_at) !== seen) throw httpError(409, 'The task changed since you opened it. Read it again, then try again.');
      const updated: Record<string, unknown> = { ...data, ...change, updated_at: nextUpdatedAt(data.updated_at) };
      for (const [key, value] of Object.entries(change)) if (value === undefined) delete updated[key];
      await fileService.writeMarkdown(taskFile, updated, content);
      await this.generateSlashCommand();
      return { ...(updated as unknown as Task), body: content || undefined, path: taskFile };
    });
  }

  async updateTask(id: string, data: Partial<Task>): Promise<Task> {
    checkTaskInput(data as Record<string, unknown>);
    if (!Object.keys(data).some((key) => !['expected_updated_at', 'expected_revision', 'file_revision'].includes(key))) throw httpError(400, 'Send at least one task field to update.');
    const sentRevision = (data as { expected_revision?: unknown }).expected_revision;
    if (sentRevision !== undefined && typeof sentRevision !== 'string') throw httpError(400, 'Send expected_revision as the file_revision of the task you edited.');
    checkBoardColumn(data.board_column, true);
    if (data.expected_updated_at !== undefined && typeof data.expected_updated_at !== 'string') {
      throw httpError(400, 'Send expected_updated_at as the timestamp of the task you edited.');
    }
    return this.withTaskLock(id, () => this.updateTaskUnlocked(id, data));
  }

  private async updateTaskUnlocked(id: string, input: Partial<Task>): Promise<Task> {
    // `expected_updated_at`: the version the user started editing from (the task page sends it). A save made from an
    // older version is refused, so it can never undo what happened meanwhile (a Request changes, an agent's update).
    // Scripts can still omit it for an unconditional edit.
    const { expected_updated_at: expected, expected_revision: expectedRevision, file_revision: _revision, ...data } = input as Partial<Task> & { expected_updated_at?: unknown; expected_revision?: unknown };
    const taskFile = path.join(this.getActiveDir(), topLevelName(id), 'task.md');
    const { data: read, content: existingContent, revision: currentRevision } = await readTaskFile(taskFile);
    const existing = readable(read, id, existingContent, taskFile);
    // The file itself, not only its timestamp: an assistant may change the task without a newer updated_at.
    if ((typeof expected === 'string' && expected !== existing.updated_at)
      || (typeof expectedRevision === 'string' && expectedRevision !== currentRevision)) {
      throw httpError(409, 'The task changed since you started editing. Your edits are not saved: load the latest version, then make them again.');
    }
    const now = nextUpdatedAt(existing.updated_at);
    const updated: Task = {
      ...existing,
      ...data,
      id,
      updated_at: now,
    };

    // A field sent as null is cleared (the task page clears a due date this way): removed, never written as `null`,
    // which no field of the task schema allows. The required ones keep what they had.
    for (const [key, value] of Object.entries(data)) {
      if (value !== null || key === 'id' || key === 'updated_at') continue;
      if (key === 'title' || key === 'status' || key === 'priority' || (TASK_LIST_FIELDS as readonly string[]).includes(key)) (updated as Record<string, unknown>)[key] = (existing as Record<string, unknown>)[key];
      else delete (updated as Record<string, unknown>)[key];
    }
    // A full draft still carries the old derived refs. Preserve older refs-only files on unrelated edits.
    if (Array.isArray(data.stakeholders) && (data.stakeholders.length || (Array.isArray(existing.stakeholders) && existing.stakeholders.length))) {
      updated.stakeholder_refs = data.stakeholders.map((s) => typeof s === 'string' ? s : s?.ref)
        .filter((ref): ref is string => typeof ref === 'string' && !!ref);
    }
    stampStatusDates(existing.status, updated, now);
    // What the server recorded about the task's origin stays as it was, whatever the request says.
    for (const key of SERVER_FIELDS) {
      if (key in existing) (updated as Record<string, unknown>)[key] = (existing as Record<string, unknown>)[key];
      else delete (updated as Record<string, unknown>)[key];
    }

    // body is the markdown content — keep it out of frontmatter
    const { path: _path, body: newBody, ...frontmatter } = updated;
    const content = typeof newBody === 'string' ? newBody : existingContent;
    // The revision of the bytes written here, never of a later read: another writer's version is never handed back as ours.
    const written = await fileService.writeMarkdown(taskFile, frontmatter as Record<string, unknown>, content);
    const savedTask = { ...updated, path: taskFile, file_revision: revisionOf(Buffer.from(written, 'utf-8')) };
    await this.generateSlashCommand();
    return savedTask;
  }

  async deleteTask(id: string): Promise<void> {
    await this.withTaskLock(id, async () => {
      const taskDir = path.join(this.getActiveDir(), topLevelName(id));
      if (!(await fileService.exists(taskDir))) {
        throw new Error(`Task not found: ${id}`);
      }
      // The id stays taken, so a new task never inherits mentions, routine receipts or run history that named this one.
      await reserveIds([id]);
      await fsp.rm(taskDir, { recursive: true, force: true });
    }, false);
  }

  /**
   * For a caller that must decide and act on a task in one step (System cleanup): runs `fn` under the task's lock, with
   * an archive that does not take the lock again. Whatever `fn` reads there is what it acts on.
   */
  async underTaskLock<T>(id: string, fn: (ops: { archive: () => Promise<void>; owned: boolean }) => Promise<T>): Promise<T> {
    const ws = workspaceService.getWorkspacePath();
    return this.withTaskLock(id, async () => {
      // `owned`: an assistant was asked to work on the task from the dashboard, or its record cannot be read.
      const owned = (await readOwner(ws, topLevelName(id))).state !== 'free';
      return fn({ archive: () => this.archiveTaskUnlocked(id), owned });
    }, false, true);
  }

  /**
   * For a background run (#585 part 5): under the task's lock (refused while another owner holds it), reads the task file
   * once and gives `fn` what it says, its `updated_at` as the page compares it, and the revision of those bytes. `fn`
   * decides and claims in the same step (writes the owner record).
   */
  async underTaskLockWithFile<T>(id: string, fn: (file: { data: Task; stamp: unknown; revision: string }) => Promise<T>): Promise<T> {
    return this.withTaskLock(id, async () => {
      const { data, revision } = await readTaskFile(path.join(this.getActiveDir(), topLevelName(id), 'task.md'));
      return fn({ data, stamp: stampText(data.updated_at), revision });
    });
  }

  /**
   * Removes a background run's owner record (#585 part 5), only the one it wrote (`ownerId`), under the task's lock. The
   * runner calls this once its run ended and everything it started is gone; a record that is another's stays.
   */
  async releaseBackgroundOwner(id: string, ownerId: string): Promise<boolean> {
    const ws = workspaceService.getWorkspacePath();
    return this.withTaskLock(id, async () => {
      const state = await readOwner(ws, topLevelName(id));
      if (state.state !== 'owned' || state.owner.kind !== 'background' || state.owner.owner_id !== ownerId) return false;
      await removeOwner(ws, topLevelName(id));
      return true;
    }, false, true);
  }

  /** Who was asked to work on the task from the dashboard (#585): read only, never changes the record. */
  async taskOwner(id: string): Promise<OwnerState> {
    return readOwner(workspaceService.getWorkspacePath(), topLevelName(id));
  }

  /**
   * Records that an assistant is asked to work on the task, then starts it with `launch`, all under the task's lock: a
   * second dashboard, a save or a release waits until the launch is dispatched. Refused (409 `task_owned`) when the task
   * already has a record, and (409) when it changed since the user saw it (`seen`), so a run never starts from a version
   * the user did not see. The record stays when the launch fails or times out: the window may still have opened, or the
   * user runs the command by hand; the user releases it on the task page.
   */
  async reserveTask<T>(id: string, input: { tool: OwnerTool; kind: TaskOwner['kind']; seen: unknown; seenRevision?: unknown }, launch: () => Promise<T>, limitMs = 4000): Promise<{ owner: TaskOwner; result: T }> {
    if (typeof input.seen !== 'string') throw httpError(400, 'Say which version of the task you saw.');
    if (input.seenRevision !== undefined && typeof input.seenRevision !== 'string') throw httpError(400, 'Say which version of the task you saw.');
    const ws = workspaceService.getWorkspacePath();
    return this.withTaskLock(id, async () => {
      const taskFile = path.join(this.getActiveDir(), topLevelName(id), 'task.md');
      const { data, revision } = await readTaskFile(taskFile);
      if (stampText(data.updated_at) !== input.seen
        || (typeof input.seenRevision === 'string' && input.seenRevision !== revision)) {
        throw httpError(409, 'The task changed since you opened it. Read it again, then try again.');
      }
      const owner = await writeOwner(ws, topLevelName(id), input.tool, input.kind);
      const key = topLevelName(id);
      try {
        // Still opening past the limit: the lock goes, but the run cannot be released until the launch has settled, so a
        // resume and a new Run never start a second window while the first may still open.
        const dispatch = launch();
        dispatching.set(key, owner.owner_id);
        void dispatch.then(() => undefined, () => undefined).then(() => { if (dispatching.get(key) === owner.owner_id) dispatching.delete(key); });
        let timer: NodeJS.Timeout | undefined;
        const limit = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(Object.assign(new Error('The assistant took too long to open.'), { timedOut: true })), limitMs); });
        return { owner, result: await Promise.race([dispatch, limit]).finally(() => clearTimeout(timer)) };
      } catch (err) {
        throw Object.assign(err instanceof Error ? err : new Error(String(err)), { owner });
      }
    });
  }

  /**
   * Resumes editing (#585): removes the record, only when it is the one the user saw (`owner_id`), so a release meant
   * for an earlier run never removes a newer one. A record that cannot be read is never removed here.
   */
  async releaseTask(id: string, ownerId: unknown, recover: unknown = false): Promise<void> {
    if (typeof ownerId !== 'string' || !ownerId) throw httpError(400, 'Say which run to release.');
    const ws = workspaceService.getWorkspacePath();
    await this.withTaskLock(id, async () => {
      const state = await readOwner(ws, topLevelName(id));
      if (state.state === 'free') return;
      if (state.state === 'unreadable') refuseOwned(state);
      if (state.state === 'owned' && state.owner.owner_id !== ownerId) {
        throw Object.assign(httpError(409, 'Someone started the assistant on this task again. Read the task again before resuming editing.'), { details: { code: 'task_owned', owner: state.owner } });
      }
      if (dispatching.get(topLevelName(id)) === ownerId) {
        throw Object.assign(httpError(409, 'The assistant is still being opened. Try again in a moment.'), { details: { code: 'task_starting' } });
      }
      // A background run (#585 part 5) is released by its runner once it ended and everything it started is gone. Here:
      // never while it may still be going (this dashboard's, or one another dashboard keeps fresh); after an interruption
      // only when the user confirms it as a recovery, having checked the task's files.
      if (state.state === 'owned' && state.owner.kind === 'background') {
        const record = await readTaskRunState(ws, topLevelName(id));
        // A record that cannot be read is no evidence either way: never resumed past it (repair it first).
        // Missing too: it is written before the launch, so its absence cannot prove the run never started.
        if (record.state === 'unreadable' || record.state === 'none') {
          throw Object.assign(httpError(409, 'Changes to this task are paused: the record of its background run cannot be read. Once nothing is working on the task, repair or remove the file named on the task page.'), { details: { code: 'task_run_unreadable', unreadable: taskRunPath(id) } });
        }
        const run = record.state === 'ok' ? record.run : null;
        // A run of the same claim that may still be going (fresh, or its process or process group still there).
        const live = run !== null && (run.run_id !== state.owner.run_id || mayBeLive(run));
        if (localTaskRuns.get(localKey(ws, id)) === state.owner.run_id || live) {
          throw Object.assign(httpError(409, 'A background run is working on this task. Stop it first, or wait for it to end.'), { details: { code: 'task_run_going' } });
        }
        if (recover !== true) {
          throw Object.assign(httpError(409, 'The background run of this task was interrupted before it could finish. Check the task and its files, then confirm to resume editing.'), { details: { code: 'task_run_interrupted' } });
        }
      }
      await removeOwner(ws, topLevelName(id));
    }, false, true);
  }

  async archiveTask(id: string): Promise<void> {
    await this.withTaskLock(id, () => this.archiveTaskUnlocked(id), false);
  }

  private async archiveTaskUnlocked(id: string): Promise<void> {
    const activeDir = path.join(this.getActiveDir(), topLevelName(id));
    const archiveDir = path.join(this.getArchiveDir(), topLevelName(id));

    if (!(await fileService.exists(activeDir))) {
      throw new Error(`Task not found: ${id}`);
    }

    // Parse and back up before moving anything. A broken task or an unavailable trash must leave the board intact.
    const original = path.join(activeDir, 'task.md');
    const { data, content } = await fileService.readMarkdown<Task>(original);
    await workspaceEntry(workspaceService.getWorkspacePath(), archiveDir, true);
    if (await fileService.exists(archiveDir)) throw httpError(409, 'A folder for this task already exists in the archive.');
    await fileService.ensureDir(this.getArchiveDir());
    await fileService.backup(original);

    // Update status to archived; a deliverable's path inside the task's own folder moves with it, so its file still opens.
    const taskFile = path.join(archiveDir, 'task.md');
    data.status = 'archived';
    if (Array.isArray(data.deliverables)) data.deliverables = inArchive(data.deliverables, id);
    data.updated_at = nextUpdatedAt(data.updated_at);
    await fsp.rename(activeDir, archiveDir);
    try {
      await fileService.writeMarkdown(taskFile, data as unknown as Record<string, unknown>, content, { backup: false });
    } catch (err) {
      await fsp.rename(archiveDir, activeDir);
      throw err;
    }
  }

  async getTaskContent(id: string): Promise<string> {
    const taskFile = await workspaceEntry(workspaceService.getWorkspacePath(), path.join(this.getActiveDir(), topLevelName(id), 'task.md'), true);
    if (!(await fileService.exists(taskFile))) {
      throw new Error(`Task not found: ${id}`);
    }
    const { content } = await fileService.readMarkdown<Task>(taskFile);
    return content;
  }

  async updateTaskContent(id: string, content: string): Promise<void> {
    await this.withTaskLock(id, async () => {
      const taskFile = path.join(this.getActiveDir(), topLevelName(id), 'task.md');
      const { data } = await fileService.readMarkdown<Task>(taskFile);
      data.updated_at = nextUpdatedAt(data.updated_at);
      await fileService.writeMarkdown(taskFile, data as unknown as Record<string, unknown>, content);
    });
  }

  private async generateTaskId(): Promise<string> {
    const ws = workspaceService.getWorkspacePath();
    const prefix = `TASK-${new Date().getFullYear()}-`;
    const activeDir = await workspaceEntry(ws, this.getActiveDir(), true);
    const archiveDir = await workspaceEntry(ws, this.getArchiveDir(), true);
    await fileService.ensureDir(activeDir);

    // Only complete task ids count. A backup directory must not advance or exhaust the sequence.
    let maxSeq = await reservedSequence(prefix);
    for (const dir of [activeDir, archiveDir]) {
      const entries = await fsp.readdir(dir).catch((err: NodeJS.ErrnoException) => {
        if (err.code === 'ENOENT') return [];
        throw err;
      });
      for (const entry of entries) {
        if (entry.startsWith(prefix) && /^\d{4}$/.test(entry.slice(prefix.length))) {
          maxSeq = Math.max(maxSeq, Number(entry.slice(prefix.length)));
        }
      }
    }

    // mkdir without recursive is an exclusive reservation shared by CLI and server writers.
    // A scan alone lets simultaneous manual and scheduled tasks overwrite the same task.md.
    for (let attempt = 0; attempt < 20; attempt++) {
      if (maxSeq >= 9999) throw httpError(409, 'All task ids for this year are taken.');
      const id = `${prefix}${String(++maxSeq).padStart(4, '0')}`;
      try {
        await fsp.mkdir(path.join(activeDir, id));
        return id;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      }
    }
    throw Object.assign(new Error('Could not reserve a new task id; try again'), { statusCode: 409 });
  }

  private async attachmentDirectory(id: string): Promise<string> {
    const dir = path.join(this.getActiveDir(), topLevelName(id));
    // Check every ancestor: an atomic attachment write only protects the final file, not linked folders. Save and
    // delete check again right before they change anything, since the folder could be replaced after this check.
    return workspaceEntry(workspaceService.getWorkspacePath(), dir, true);
  }

  /**
   * The task's folder for Open folder, relative to the workspace: `tasks/active/<id>`, or `tasks/archive/<id>` once
   * archived. Read only. Not found when neither holds the task; a linked folder is refused (see workspaceEntry).
   */
  async taskFolder(id: string): Promise<string> {
    const name = topLevelName(id);
    for (const dir of [this.getActiveDir(), this.getArchiveDir()]) {
      if (!(await fileService.exists(path.join(dir, name, 'task.md')))) continue;
      const folder = await workspaceFolder(workspaceService.getWorkspacePath(), path.join(dir, name));
      if (folder) return folder;
    }
    throw new Error(`Task not found: ${id}`);
  }

  /**
   * What the task's folder shows of the work so far, for each deliverable's progress on the task page: the files in
   * `deliverables/` (name and when last written, never their content), how many execution logs there are, and when
   * anything in the folder last changed. Only what is on disk: an agent that is reading writes nothing, so its reads
   * never show here. Linked files and the app's own dot files are left out, and a linked folder is refused. Active
   * tasks only.
   */
  async workProgress(id: string): Promise<TaskWorkProgress> {
    const ws = workspaceService.getWorkspacePath();
    const taskDir = await this.attachmentDirectory(id);
    // No part of the path may be a link (a linked folder could list files from outside the workspace).
    const taskFile = await workspaceEntry(ws, path.join(taskDir, 'task.md')).catch((err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT' || err.code === 'ENOTDIR') throw new Error(`Task not found: ${id}`);
      throw err;
    });
    // Real files directly in the folder, newest first. A folder that is not there yet is empty; a linked one is refused.
    const files = async (dir: string): Promise<Array<{ name: string; modified: string }>> => {
      const full = await workspaceEntry(ws, path.join(taskDir, dir)).catch((err: NodeJS.ErrnoException) => {
        if (err.code === 'ENOENT') return null;
        throw err;
      });
      if (!full) return [];
      const entries = await fsp.readdir(full, { withFileTypes: true }).catch((err: NodeJS.ErrnoException) => {
        if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return [];
        throw err;
      });
      const out: Array<{ name: string; modified: string }> = [];
      for (const entry of entries) {
        if (!entry.isFile() || entry.name.startsWith('.')) continue;
        const stat = await fsp.lstat(path.join(full, entry.name)).catch(() => null);
        if (stat?.isFile()) out.push({ name: entry.name, modified: stat.mtime.toISOString() });
      }
      return out.sort((a, b) => b.modified.localeCompare(a.modified));
    };
    const deliverables = await files('deliverables');
    const executions = await files('executions');
    const notes = await files('notes');
    const times = [(await fsp.lstat(taskFile)).mtime.toISOString(), ...[...deliverables, ...executions, ...notes].map((f) => f.modified)];
    return {
      deliverable_files: deliverables,
      execution_logs: executions.length,
      last_activity_at: times.reduce((a, b) => (b > a ? b : a)),
    };
  }

  async listTaskFiles(id: string): Promise<FolderFile[]> {
    const taskDir = await this.attachmentDirectory(id);
    if (!(await fileService.exists(taskDir))) throw new Error(`Task not found: ${id}`);

    const entries = await fsp.readdir(taskDir, { withFileTypes: true });
    const results: FolderFile[] = [];
    for (const entry of entries) {
      // Dot files are the app's own records (such as the names and terms check's), never the user's files.
      if (!entry.isFile() || entry.name === 'task.md' || entry.name.startsWith('.')) continue;
      const filePath = path.join(taskDir, entry.name);
      const stat = await fsp.stat(filePath);
      results.push(await withOfficeCheck({
        name: entry.name,
        size: stat.size,
        modified: stat.mtime.toISOString(),
        type: path.extname(entry.name).slice(1).toLowerCase() || 'file',
      }, filePath));
    }
    return results.sort((a, b) => b.modified.localeCompare(a.modified));
  }

  async saveTaskFile(id: string, originalName: string, buffer: Buffer): Promise<FolderFile> {
    return this.withTaskLock(id, async () => {
      const taskDir = await this.attachmentDirectory(id);
      if (!(await fileService.exists(taskDir))) throw new Error(`Task not found: ${id}`);
      return saveAttachment(taskDir, originalName, buffer, 'task.md', workspaceService.getWorkspacePath());
    });
  }

  async deleteTaskFile(id: string, filename: string): Promise<void> {
    const safe = topLevelName(filename);
    if (safe.toLowerCase() === 'task.md') throw new Error('Invalid file name: cannot delete task.md');
    // No task folder (or something else in its place): no files either, as before the lock was taken here.
    const dir = await this.attachmentDirectory(id);
    if (!(await fsp.stat(dir).then((st) => st.isDirectory(), () => false))) throw httpError(404, `File not found: ${safe}`);
    await this.withTaskLock(id, async () => {
      await deleteAttachment(await this.attachmentDirectory(id), safe, workspaceService.getWorkspacePath());
    });
  }

  /** Runs `fn` under the task's lock, refused while an assistant was asked to work on the task (an execution package). */
  async whileNotOwned<T>(id: string, fn: () => Promise<T>): Promise<T> {
    return this.withTaskLock(id, fn);
  }
}
