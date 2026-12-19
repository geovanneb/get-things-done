import { supportsReport } from './draftReport';
import { draftPrompt, finishDraft, freezeDraft } from './prepareDraft';
import { draftSpaceAvailable, hasDraft } from './taskDraft';
import { publicationState } from './draftPublication';
import * as fsp from 'fs/promises';
import { constants as fsConstants } from 'fs';
import * as path from 'path';
import { createHash, randomBytes } from 'crypto';
import {
  AgentRunnerService, ClaudeCodeAdapter, accountFingerprint, freeTaskSlot, onStopTaskRun, onTaskRunElsewhere, runEvents,
  takeTaskSlot, writeRunnerSettings, type AgentRunnerAdapter, type RunHandle, type RunOutcome, type RunStep, type StopReason,
} from './agentRunner';
import { WorkspaceService, selectedWorkspacePath, withWorkspacePath } from './workspace';
import { TaskService } from './taskService';
import { OutputService } from './outputService';
import { checkTaskOutputs, logDate } from './outputCheck';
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
  | 'owned' | 'running_elsewhere' | 'rework_shape' | 'rework_requests' | 'rework_file' | 'rework_logs';

/** What kind of run: a task's first run, or an update after Request changes (one file, one open request). */
export type RunKind = 'first' | 'rework';

/** A rework's frozen state: the file it updates, the whole feedback history, the run logs before it. */
interface ReworkSnapshot {
  /** Workspace-relative path of the one deliverable file, and its bytes' digest. */
  output: { path: string; sha: string };
  /** The task file's digest when the run started (its copy is kept with the file's). */
  task_sha: string;
  /** The previous file's digest with all spacing removed: a change of spacing only is no change. */
  squeezed: string;
  /** The task's `updated_at` when the run started: an update must move it on. */
  updated_at: string;
  /** Every change request in order, as `id, request_id, requested_at, feedback digest, status, addressed_at`. */
  requests: string[];
  /** Index of the one open request in `requests`. */
  open: number;
  /** The run logs before the run: name and digest. */
  logs: Array<{ name: string; sha: string }>;
}

/** What a run started with, to verify it against afterwards. */
interface Snapshot { kind: RunKind; rows: Array<{ id: string; format: string; template_ref: string }>; started_at: string; rework?: ReworkSnapshot }

/** A live step, as the page may see it: what kind of call, and the deliverable it wrote, when that is certain. */
export interface TaskRunStep { kind: RunStep['kind'] }

/** A confirmed save of a deliverable's file, seen during this run: its id and when it was seen. Nothing else. */
export interface TaskRunSaved { deliverable_id: string; observed_at: string }

function savedList(observed: Record<string, string>): TaskRunSaved[] {
  return Object.keys(observed).sort().map((id) => ({ deliverable_id: id, observed_at: observed[id]! }));
}

/** The run as the page sees it: the record plus, while it goes in this dashboard, its last steps. */
export type TaskRunView = TaskRun & {
  steps?: TaskRunStep[]; saved?: TaskRunSaved[]; step_count?: number; last_step_at?: string | null; local?: boolean;
  /** Ended, and the task changed since its result was decided: an earlier run, not the task's state now. */
  earlier?: boolean;
};

interface Going {
  draft?: Awaited<ReturnType<typeof freezeDraft>>;
  workspace: string;
  id: string;
  run: TaskRun;
  /** A rework that passed its check: a digest of what was checked (task file, the file, both folders), compared again
   *  right before success is recorded. */
  reworkSeal?: string | null;
  ownerId: string;
  snapshot: Snapshot;
  handle: RunHandle | null;
  stopRequested: StopReason | null;
  steps: TaskRunStep[];
  /** Per deliverable: when a confirmed save of its file was last seen during this run (#585 part 6b). */
  observed: Record<string, string>;
  /** File checks going for confirmed writes: at most MAX_INSPECTIONS; more are dropped, never queued. */
  inspecting: number;
  stepCount: number;
  lastStepAt: string | null;
  heartbeat: NodeJS.Timeout | null;
  /** Set when the run's end is being handled: it is handled once, whatever reports it again. */
  ending: boolean;
  /** When the assistant was launched (ms): what the run did is dated from here. */
  launchedAt?: number;
  writes: Promise<unknown>;
  done: Promise<void>;
  resolveDone: () => void;
}

const KEEP_STEPS = 50;
const DELIVERABLE_ID = /^[A-Za-z0-9_-]{1,40}$/;
const BACKGROUND_FORMATS = new Set(['md', 'html']);
const WRITE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
/** A rework's file and each run log are read whole to digest them: larger ones are refused, never digested in part. */
const REWORK_MAX_BYTES = 5 * 1024 * 1024;
const LOG_MAX_BYTES = 1024 * 1024;
const MAX_LOGS = 200;
/** An agent's name as a task names it (`executive-report-writer`). */
const AGENT_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;
const EXTENSION: Record<string, string> = { md: '.md', html: '.html' };

const sha256 = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');
const squeezed = (data: Buffer) => sha256(data.toString('utf-8').replace(/\s+/g, ''));

/**
 * A file of the task read whole, only when it is plainly a file of its own: no link anywhere on its path, not a link
 * itself, not hard-linked elsewhere (an edit in place would change the other one too), not empty, not over `max`.
 * Opened without following links and without blocking (a pipe in its place is not waited on). Null otherwise.
 */
async function ownFile(ws: string, full: string, max: number): Promise<Buffer | null> {
  const entry = await workspaceEntry(ws, full).catch(() => null);
  if (!entry) return null;
  let handle: fsp.FileHandle | null = null;
  try {
    handle = await fsp.open(entry, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
    const st = await handle.stat();
    if (!st.isFile() || st.nlink !== 1 || st.size === 0 || st.size > max) return null;
    const data = await handle.readFile();
    return data.length === st.size ? data : null;
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => {});
  }
}

/**
 * The names in one of the task's folders. [] only when that folder alone is missing and its parent is a real folder
 * (checked without following links); null when it cannot be read, is a link or a file, or a folder above it is gone.
 */
export async function folderNames(ws: string, dir: string): Promise<string[] | null> {
  try {
    const full = await workspaceEntry(ws, dir);
    const st = await fsp.lstat(full);
    if (!st.isDirectory()) return null;
    return (await fsp.readdir(full)).sort();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return null;
    const parent = await workspaceEntry(ws, path.dirname(dir)).catch(() => null);
    const pst = parent ? await fsp.lstat(parent).catch(() => null) : null;
    if (!pst || !pst.isDirectory()) return null;
    // The leaf itself must still be missing (not a folder a moment later): checked once more without following links.
    return await fsp.lstat(path.resolve(dir)).then(() => null, (e: NodeJS.ErrnoException) => (e.code === 'ENOENT' ? [] : null));
  }
}

/** A timestamp as text, whether the YAML kept it as a string or parsed it as a date (unquoted ISO). '' otherwise. */
function isoText(v: unknown): string {
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? '' : v.toISOString();
  return typeof v === 'string' ? v : '';
}

/** A timestamp as one spelling of its moment (ISO with milliseconds, UTC); '' when it is not one. */
function isoMoment(v: unknown): string {
  // A parsed date is already a real moment; text must be a real calendar date and time (no June 31: Date.parse would
  // roll it over to July 1) before it counts as a moment.
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? '' : v.toISOString();
  const text = isoText(v).replace(/^(\d{4}-\d{2}-\d{2})[t ]/, '$1T');
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?\s*(?:Z|[+-]\d{2}(?::?\d{2})?)?)?$/.exec(text);
  if (!m) return '';
  const [y, mo, d, h = '0', mi = '0', se = '0'] = m.slice(1).map((x) => x ?? '0') as string[];
  const days = new Date(Date.UTC(Number(y), Number(mo), 0)).getUTCDate();
  if (Number(mo) < 1 || Number(mo) > 12 || Number(d) < 1 || Number(d) > days || Number(h) > 23 || Number(mi) > 59 || Number(se) > 59) return '';
  const ms = Date.parse(text);
  return Number.isNaN(ms) ? '' : new Date(ms).toISOString();
}

/** Fields that hold a timestamp: written quoted or unquoted, a text and a date with the same moment are the same. */
const TIMESTAMP_KEYS = new Set(['created_at', 'updated_at', 'start_date', 'due_date', 'done_date', 'requested_at', 'addressed_at', 'since', 'follow_up', 'set_at']);

/**
 * JSON with object keys in a fixed order, for comparing parsed task data. A date counts as its text only in a
 * timestamp field; anywhere else (a title, say) a date is not the same as text. NaN and Infinity keep their own text.
 */
function canonical(value: unknown, key = ''): string {
  if (Array.isArray(value)) return `[${value.map((v) => canonical(v, key)).join(',')}]`;
  if (value instanceof Date) {
    const iso = Number.isNaN(value.getTime()) ? 'invalid' : value.toISOString();
    // Outside a timestamp field a date gets a token no parsed value can produce (not JSON).
    return TIMESTAMP_KEYS.has(key) ? JSON.stringify(iso) : `@date(${iso})`;
  }
  if (value && typeof value === 'object') {
    return `{${Object.keys(value as object).sort().map((k) => `${JSON.stringify(k)}:${canonical((value as Record<string, unknown>)[k], k)}`).join(',')}}`;
  }
  if (typeof value === 'number' && !Number.isFinite(value)) return `#${String(value)}`;
  if (typeof value === 'string' && TIMESTAMP_KEYS.has(key)) {
    // The same moment however it is spelled (T, t or a space; quoted or not): as in the request check.
    const moment = isoMoment(value.replace(/^(\d{4}-\d{2}-\d{2})[t ]/, '$1T'));
    if (moment) return JSON.stringify(moment);
  }
  return JSON.stringify(value) ?? 'undefined';
}

/** A change request as frozen for comparison; null when the entry is not a well-formed request. */
function requestKey(raw: unknown): { key: string; id: string; requestId: string; open: boolean; requestedAt: string } | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const str = (k: string) => (typeof r[k] === 'string' && (r[k] as string).trim() ? r[k] as string : null);
  const id = str('id');
  const requestId = str('request_id');
  const requestedAt = isoMoment(r['requested_at']) || null;
  const feedback = str('feedback');
  const status = r['status'];
  if (!id || !requestId || !requestedAt || !feedback || Number.isNaN(Date.parse(requestedAt))) return null;
  if (status !== 'open' && status !== 'addressed') return null;
  const addressedRaw = r['addressed_at'];
  const addressedAt = isoMoment(addressedRaw);
  if (status === 'addressed' && (!addressedAt || Number.isNaN(Date.parse(addressedAt)))) return null;
  if (status === 'open' && addressedRaw !== undefined) return null;
  const key = JSON.stringify([id, requestId, requestedAt, sha256(feedback), status, status === 'addressed' ? addressedAt : '']);
  return { key, id, requestId, open: status === 'open', requestedAt };
}

/** Every change request, well-formed and with no id or retry key twice; null otherwise. */
function requestList(value: unknown): Array<NonNullable<ReturnType<typeof requestKey>>> | null {
  if (!Array.isArray(value)) return null;
  const out = value.map(requestKey);
  if (out.some((r) => r === null)) return null;
  const list = out as Array<NonNullable<ReturnType<typeof requestKey>>>;
  if (new Set(list.map((r) => r.id)).size !== list.length || new Set(list.map((r) => r.requestId)).size !== list.length) return null;
  return list;
}

/** The run logs in `executions/` with their digests; null when one is not plainly a small file of its own. */
async function logInventory(ws: string, dir: string, max = MAX_LOGS): Promise<Array<{ name: string; sha: string }> | null> {
  const names = await folderNames(ws, dir);
  if (!names || names.length > max) return null;
  const out: Array<{ name: string; sha: string }> = [];
  for (const name of names) {
    const data = await ownFile(ws, path.join(dir, name), LOG_MAX_BYTES);
    if (!data) return null;
    out.push({ name, sha: sha256(data) });
  }
  return out;
}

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

/** At most this many file checks for confirmed writes at once per run; more are dropped (never queued). */
export const MAX_INSPECTIONS = 8;

/**
 * The one deliverable a file name belongs to: its name starts with exactly one of the task's deliverable ids followed by
 * `_`, `-` or `.` (any case). Two matches (DEL-01 and DEL-01-A for `DEL-01-A.md`) or none: no deliverable.
 */
export function deliverableForName(name: string, ids: string[]): string | null {
  const n = name.toLowerCase();
  const hits = ids.filter((id) => ['_', '-', '.'].some((sep) => n.startsWith(`${id.toLowerCase()}${sep}`)));
  return hits.length === 1 ? hits[0]! : null;
}

/**
 * After a write the tool reported done: the deliverable whose file it was, when the target is a regular file directly in
 * this active task's `deliverables/` folder, reached with no link anywhere in its path, named after exactly one
 * deliverable. Null for anything else, including a check that fails. Never returns or keeps the path.
 */
export async function confirmedDeliverable(ws: string, taskId: string, target: string, ids: string[]): Promise<string | null> {
  try {
    // A parent step anywhere ("a/b/../x") could pass through a linked folder before it is folded away: refused as named.
    if (target.split(/[\\/]/).some((part) => part === '..' || part === '.')) return null;
    const roots = [ws];
    try { roots.push(await fsp.realpath(ws)); } catch { /* the workspace path alone */ }
    let candidate: string | null = null;
    for (const root of roots) {
      const rel = path.relative(root, path.resolve(root, target));
      if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) { candidate = path.join(ws, rel); break; }
    }
    if (!candidate) return null;
    const folder = path.join(ws, 'tasks', 'active', topLevelName(taskId), 'deliverables');
    if (path.dirname(candidate) !== folder) return null;
    const full = await workspaceEntry(ws, candidate);
    const stat = await fsp.lstat(full);
    // A hard link is another name for some other file: not this deliverable's own file.
    if (!stat.isFile() || stat.nlink !== 1) return null;
    return deliverableForName(path.basename(candidate), ids);
  } catch {
    return null;
  }
}

export class TaskRunService {
  /** Tests only: called between the check of a finished run and the check again before it is recorded. */
  static testHooks: { afterVerdict?: (workspace: string) => Promise<void> } = {};

  constructor(private readonly adapter: AgentRunnerAdapter = new ClaudeCodeAdapter()) {}

  /** For tests: whether a task run holds the slot here. */
  static going(): string | null {
    return going ? going.id : null;
  }

  /** A deliverable row's id, template and format, as background runs accept them (any status); refuses otherwise. */
  private async rowShape(ws: string, outputs: OutputService, d: Record<string, unknown>): Promise<Snapshot['rows'][number]> {
    const rid = d['id'];
    if (typeof rid !== 'string' || !DELIVERABLE_ID.test(rid)) throw notEligible('bad_row', 'A deliverable has no id, or the same id twice. Fix the deliverables first.');
    if (d['status'] === 'cancelled') throw notEligible('cancelled_rows', 'This task has a cancelled deliverable. Remove it first, or use Run in Claude Code.');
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
    const rowFormat = typeof d['format'] === 'string' ? d['format'].toLowerCase() : null;
    if (rowFormat !== format) throw notEligible('format_mismatch', 'A deliverable\'s format does not match its output template. Choose the template again under Deliverables.');
    return { id: rid, format, template_ref: ref };
  }

  /** The checks every background run shares, after the task's own: no meeting, and the workspace's task command. */
  private async commonChecks(ws: string, taskDir: string): Promise<void> {
    const content = await fsp.readFile(path.join(taskDir, 'task.md'), 'utf-8').catch(() => '');
    if (/\]\(\/meetings\//.test(content)) {
      throw notEligible('meeting', 'This task uses a meeting. Its files are checked with a command a background run can\'t use yet: use Run in Claude Code.');
    }
    const command = await workspaceEntry(ws, path.join(ws, '.claude', 'commands', 'gtd-task.md')).catch(() => null);
    const readable = command
      ? await fsp.lstat(command).then(async (st) => st.isFile() && (await fsp.access(command, fsp.constants.R_OK).then(() => true, () => false)), () => false)
      : false;
    if (!readable) throw notEligible('no_command', 'This workspace is not set up for Claude Code (its task command is missing). Set up Claude Code for the workspace first.');
  }

  /**
   * An update after Request changes, in the narrow shape a background run can check afterwards: one Markdown or HTML
   * deliverable, complete, whose file is the only entry in the task's deliverables folder; exactly one open change
   * request, every request well-formed; run logs that are plain small files. The snapshot freezes all of it.
   */
  private async reworkEligibility(ws: string, name: string, taskDir: string, task: Record<string, unknown>): Promise<Snapshot> {
    const list = requestList(task['change_requests']);
    if (!list) throw notEligible('rework_requests', 'A change request on this task is incomplete or appears twice. Reworking it in the background needs every request saved in full: use Run in Claude Code.');
    const openAt = list.flatMap((r, i) => (r.open ? [i] : []));
    if (openAt.length !== 1) throw notEligible('rework_shape', 'Background updates handle one open change request at a time. This task has more: use Run in Claude Code.');
    const rows = Array.isArray(task['deliverables']) ? task['deliverables'] as unknown[] : [];
    if (rows.length !== 1) throw notEligible('rework_shape', 'Background updates handle a task with one deliverable. This task has more (or none): use Run in Claude Code.');
    const d = (rows[0] && typeof rows[0] === 'object' ? rows[0] : {}) as Record<string, unknown>;
    const row = await this.rowShape(ws, new OutputService(), d);
    if (d['status'] !== 'complete') throw notEligible('rework_shape', 'The deliverable is not marked complete yet, so there is no version to update: use Run in Claude Code.');
    const prefix = `tasks/active/${name}/deliverables/`;
    const fp = typeof d['file_path'] === 'string' ? d['file_path'] : '';
    const file = fp.slice(prefix.length);
    if (!fp.startsWith(prefix) || !file || file.includes('/') || file.includes('\\') || file.startsWith('.') || !file.toLowerCase().endsWith(EXTENSION[row.format]!)) {
      throw notEligible('rework_file', 'The deliverable\'s file is not where background updates can check it (a file of its own in the task\'s deliverables folder): use Run in Claude Code.');
    }
    const names = await folderNames(ws, path.join(taskDir, 'deliverables'));
    if (!names || names.length !== 1 || names[0] !== file) {
      throw notEligible('rework_file', 'The task\'s deliverables folder holds other files too. Background updates change one file and nothing else: use Run in Claude Code.');
    }
    const output = await ownFile(ws, path.join(ws, ...fp.split('/')), REWORK_MAX_BYTES);
    if (!output) throw notEligible('rework_file', 'The deliverable\'s file could not be read as a file of its own (missing, empty, linked or very large): use Run in Claude Code.');
    const logs = await logInventory(ws, path.join(taskDir, 'executions'));
    if (!logs) throw notEligible('rework_logs', 'The task\'s run logs could not all be read as plain files: use Run in Claude Code.');
    const taskFile = await ownFile(ws, path.join(taskDir, 'task.md'), REWORK_MAX_BYTES);
    if (!taskFile) throw notEligible('not_found', 'This task is not in the active list.');
    await this.commonChecks(ws, taskDir);
    return {
      kind: 'rework', rows: [row], started_at: new Date().toISOString(),
      rework: {
        output: { path: fp, sha: sha256(output) }, task_sha: sha256(taskFile), squeezed: squeezed(output),
        updated_at: isoText(task['updated_at']), requests: list.map((r) => r.key), open: openAt[0]!, logs,
      },
    };
  }

  /** The run id of the task's run going here, if it is the one going. */
  static runIdOf(id: string): string | null {
    return going && going.id === id ? going.run.run_id : null;
  }

  /**
   * Whether the task can run in the background now, without changing anything: the first refusal, or the snapshot to
   * start with. Run again under the task's lock right before the claim.
   */
  async eligibility(ws: string, id: string, data?: Record<string, unknown>, draft = false): Promise<Snapshot> {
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
    if (hasDraft(ws, name) || await publicationState(ws, name) !== 'none')
      throw notEligible('owned', 'Review the pending draft or previous save first.');
    const status = typeof task['status'] === 'string' ? task['status'] : '';
    const requests = task['change_requests'];
    // After Request changes: an update of the task's one file (a rework run), checked on its own.
    if (status === 'in_progress' && Array.isArray(requests) && requests.some((r) => r && typeof r === 'object' && (r as Record<string, unknown>)['status'] === 'open')) {
      return this.reworkEligibility(ws, name, taskDir, task);
    }
    if (status !== 'backlog' && status !== 'ready') {
      throw notEligible('status', 'Background runs start a task that has not been worked on yet. This one is past that: use Run in Claude Code.');
    }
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
      if (!BACKGROUND_FORMATS.has(format) && !(draft && format === 'pdf' && d['file_path'] === undefined
        && out.filter(r => r.format === 'pdf').length < 3 && await supportsReport(ws, ref))) {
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
    return { kind: 'first', rows: out, started_at: new Date().toISOString() };
  }

  /** The task's current or last run; with live steps while this dashboard runs it. */
  async get(id: string): Promise<TaskRunView | null> {
    const ws = workspaceService.getWorkspacePath();
    const name = topLevelName(id);
    if (going && going.workspace === ws && going.id === name) {
      return { ...going.run, steps: [...going.steps], saved: savedList(going.observed), step_count: going.stepCount, last_step_at: going.lastStepAt, local: true };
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
    /** The kind of run the page offered: a first run unless it says otherwise (older pages say nothing). */
    kind?: unknown;
    draft?: boolean;
    /** Started from the waiting line: checked right before the spawn (the line still wants it). */
    mayLaunch?: () => boolean;
    /** Started from the waiting line: run under the workspace lease, before the claim; a code refuses the start. */
    admit?: () => Promise<string | null>;
  }): Promise<TaskRunView> {
    if (input.kind !== undefined && input.kind !== 'first' && input.kind !== 'rework') throw httpError(400, 'Unknown kind of run.');
    const expectedKind: RunKind = input.kind === 'rework' ? 'rework' : 'first';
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
      workspace: ws, id: name, ownerId: '', snapshot: { kind: 'first', rows: [], started_at: now },
      run: { task_id: name, run_id: runId, status: 'starting', started_at: now, ended_at: null, heartbeat_at: now, pid: null },
      handle: null, stopRequested: null, steps: [], observed: {}, inspecting: 0, stepCount: 0, lastStepAt: null, heartbeat: null, ending: false, writes: Promise.resolve(), done, resolveDone,
    };
    going = current;
    localTaskRuns.set(localKey(ws, name), runId);
    runEvents.emit('change', ws);
    let claimed = false;
    let leased = false;
    try {
      await this.eligibility(ws, name, undefined, input.draft);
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
      if (input.draft && check.trusted !== true) throw httpError(409, 'Check workspace trust in Claude Code first.', 'runner_problem');
      if (check.problems.length) throw httpError(409, check.problems[0]!.message, 'runner_problem');
      if (accountFingerprint(check) !== input.account) throw httpError(409, 'Another Claude account is signed in for dashboard runs now. Read the page again, then start the task.', 'account_changed');
      if (current.stopRequested) throw httpError(409, 'Stopped before it started.', 'stopped');

      // Decide and claim in one step, under the task's lock: same version, still eligible, nobody else on it.
      await withWorkspacePath(ws, () => new TaskService().underTaskLockWithFile(name, async (file) => {
        if (file.stamp !== input.seen || file.revision !== input.seenRevision) {
          throw httpError(409, 'The task changed since you opened it. Read it again, then start it.', 'changed');
        }
        const snapshot = await this.eligibility(ws, name, file.data as unknown as Record<string, unknown>, input.draft);
        // Never a different kind of run than the page offered (the task changed under it).
        if (snapshot.kind !== expectedKind) throw httpError(409, 'The task changed. Review it again before starting.', 'kind_changed');
        current.snapshot = { ...snapshot, started_at: current.run.started_at };
        if (current.stopRequested) throw httpError(409, 'Stopped before it started.', 'stopped');
        // A rework keeps the previous version first: a copy of the file and the task file, outside the task's folder,
        // checked against the snapshot. Without it the run does not start.
        if (current.snapshot.rework && !input.draft) await this.keepPrevious(ws, name, runId, current.snapshot.rework);
        if (current.stopRequested) throw httpError(409, 'Stopped before it started.', 'stopped');
        if (input.draft && (!draftSpaceAvailable() || !/^TASK-\d{4}-\d{4}$/.test(name)))
          throw httpError(409, 'The draft cannot be started. Check your other drafts first.', 'busy');
        if (input.draft) current.draft = await freezeDraft(ws, name, file.revision, Date.parse(current.run.started_at));
        const owner = await writeOwner(ws, name, 'claude-code', 'background', new Date(), runId);
        current.ownerId = owner.owner_id;
        claimed = true;
        // The intent, before the launch: a crash from here on still leaves a record that blocks a second writer.
        current.run = await writeTaskRun(ws, { ...current.run, ...(current.snapshot.kind === 'rework' ? { kind: 'rework' as const } : {}), heartbeat_at: new Date().toISOString() });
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
          current.handle = this.adapter.start(ws, current.draft ? draftPrompt(name, current.snapshot.rows.some(r => r.format === 'pdf')) : `/gtd-task ${name}`, (outcome) => { void this.finish(current, outcome); },
            undefined, (step) => this.onStep(current, step), check.launch_key, current.draft ? { ...TASK_LIMITS, draft: true } : TASK_LIMITS, (target) => this.onWrite(current, target));
          return current.handle;
        }, (h) => h.pid ?? null);
        if (!current.handle) throw httpError(500, 'The run did not start.');
        current.launchedAt = Date.now();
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

  /**
   * Keeps the previous version of a rework's file and the task file in `.situation-board/task-runs/previous/<TASK-ID>/
   * <run>/` (outside what the assistant may change in the task's folder): created new for this run, never replaced,
   * never removed by the app, each copy read back and compared with the snapshot's digest.
   */
  private async keepPrevious(ws: string, name: string, runId: string, rework: ReworkSnapshot): Promise<void> {
    const failed = () => httpError(409, 'The previous version could not be kept safely, so the update did not start.', 'backup_failed');
    const dir = await workspaceEntry(ws, path.join(ws, '.situation-board', 'task-runs', 'previous', name, runId), true).catch(() => null);
    if (!dir) throw failed();
    try {
      await fsp.mkdir(path.dirname(dir), { recursive: true });
      await fsp.mkdir(dir);
      const copies: Array<[string, string, string]> = [
        [path.join(ws, ...rework.output.path.split('/')), path.join(dir, path.posix.basename(rework.output.path)), rework.output.sha],
        [path.join(ws, 'tasks', 'active', name, 'task.md'), path.join(dir, 'task.md'), rework.task_sha],
      ];
      for (const [from, to, sha] of copies) {
        await fsp.copyFile(from, to, fsConstants.COPYFILE_EXCL);
        const copy = await ownFile(ws, to, REWORK_MAX_BYTES);
        if (!copy || sha256(copy) !== sha) throw failed();
      }
    } catch (err) {
      throw (err as { details?: { code?: string } }).details?.code === 'backup_failed' ? err : failed();
    }
  }

  /** Whether a rework's kept copies (previous file and task file) are still exactly what was kept before launch. */
  private async keptIntact(current: Going, rework: ReworkSnapshot): Promise<boolean> {
    const kept = path.join(current.workspace, '.situation-board', 'task-runs', 'previous', current.id, current.run.run_id);
    const file = await ownFile(current.workspace, path.join(kept, path.posix.basename(rework.output.path)), REWORK_MAX_BYTES);
    const task = await ownFile(current.workspace, path.join(kept, 'task.md'), REWORK_MAX_BYTES);
    return !!file && sha256(file) === rework.output.sha && !!task && sha256(task) === rework.task_sha;
  }

  /** A rework after a clean end: the one file changed, the open request addressed, nothing else touched. */
  private async verifyRework(current: Going, rework: ReworkSnapshot, data: Record<string, unknown>): Promise<Pick<TaskRun, 'status' | 'reason' | 'findings'>> {
    const incomplete = (reason: TaskRunReason, findings: TaskRunFinding[] = []) => ({ status: 'incomplete' as const, reason, findings });
    const ws = current.workspace;
    const taskDir = path.join(ws, 'tasks', 'active', current.id);
    const expected = current.snapshot.rows[0]!;
    const rows = (Array.isArray(data['deliverables']) ? data['deliverables'] : []) as Array<Record<string, unknown>>;
    const d = rows[0];
    if (rows.length !== 1 || !d || d['id'] !== expected.id || d['template_ref'] !== expected.template_ref
      || String(d['format']).toLowerCase() !== expected.format || d['fill_file'] !== undefined) return incomplete('rows_changed');
    if (d['status'] !== 'complete') return incomplete('not_complete', [{ code: 'not_complete', deliverable: expected.id }]);
    // The same file, at the same place: a new name is not checked here (the previous version stays kept either way).
    if (d['file_path'] !== rework.output.path) return incomplete('path_changed', [{ code: 'path_changed', deliverable: expected.id }]);
    const names = await folderNames(ws, path.join(taskDir, 'deliverables'));
    if (!names || names.length !== 1 || names[0] !== path.posix.basename(rework.output.path)) return incomplete('extra_files');
    const now = await ownFile(ws, path.join(ws, ...rework.output.path.split('/')), REWORK_MAX_BYTES);
    if (!now) return incomplete('file_missing', [{ code: 'file_missing', deliverable: expected.id }]);
    // The kept copies of the previous version must still be exactly what was kept: a success promises them.
    if (!(await this.keptIntact(current, rework))) return incomplete('copy_lost');
    // Changed in its content, not only in spacing (compared with the digest taken before the run).
    if (sha256(now) === rework.output.sha || squeezed(now) === rework.squeezed) return incomplete('nothing_changed', [{ code: 'nothing_changed', deliverable: expected.id }]);
    // The task file was saved by the update: its `updated_at` moved on.
    const updatedNow = Date.parse(isoText(data['updated_at']));
    if (!(updatedNow > Date.parse(rework.updated_at))) return incomplete('requests_changed');
    // The feedback history: the same requests in the same order; only the open one moved to addressed, after the start.
    const list = requestList(data['change_requests']);
    if (!list || list.length !== rework.requests.length) return incomplete('requests_changed');
    const since = Date.parse(current.snapshot.started_at) - 1000;
    const launched = current.launchedAt ?? Date.parse(current.snapshot.started_at);
    for (let i = 0; i < list.length; i++) {
      const was = JSON.parse(rework.requests[i]!) as string[];
      const is = JSON.parse(list[i]!.key) as string[];
      if (was.slice(0, 4).join('\u0000') !== is.slice(0, 4).join('\u0000')) return incomplete('requests_changed');
      if (i !== rework.open) {
        if (list[i]!.key !== rework.requests[i]) return incomplete('requests_changed');
        continue;
      }
      if (list[i]!.open) return incomplete('requests_open');
      // Addressed during this run: after it was launched (and after the request), and not in the future.
      const at = Date.parse(is[5]!);
      const from = Math.max(launched, Date.parse(list[i]!.requestedAt)) - 1000;
      if (!(at >= from && at <= Date.now() + 5_000)) return incomplete('requests_changed');
    }
    // The run logs: every earlier one as it was, and exactly one new entry, which is a non-empty Markdown log dated
    // within the run. Names are compared first, so an extra entry (even a folder) is said as extra, not as damage.
    const execDir = path.join(taskDir, 'executions');
    const logNames = await folderNames(ws, execDir);
    if (!logNames) return incomplete('logs_changed');
    const was = new Map(rework.logs.map((l) => [l.name, l.sha]));
    for (const [n, sha] of was) {
      const data = logNames.includes(n) ? await ownFile(ws, path.join(execDir, n), LOG_MAX_BYTES) : null;
      if (!data || sha256(data) !== sha) return incomplete('logs_changed');
    }
    const added = logNames.filter((n) => !was.has(n));
    if (!added.length) return incomplete('no_new_log');
    if (added.length !== 1) return incomplete('extra_log');
    const end = Date.now() + 5_000;
    const log = added[0]!;
    const at = Date.parse(logDate(log) ?? '');
    if (!log.endsWith('.md') || log.startsWith('.') || !(at >= since && at <= end)) return incomplete('no_new_log');
    const text = await ownFile(ws, path.join(execDir, log), LOG_MAX_BYTES);
    if (!text || !text.toString('utf-8').trim()) return incomplete('no_new_log');
    const check = await checkTaskOutputs(current.id);
    if (check.findings.length) {
      return incomplete('output_check', check.findings.slice(0, 20).map((f) => {
        const fd = (f as { deliverable?: unknown }).deliverable;
        return typeof fd === 'string' && DELIVERABLE_ID.test(fd) ? { code: f.code, deliverable: fd } : { code: f.code };
      }));
    }
    // Nothing else in the task file changed: its text and every field are as kept before the run, apart from what an
    // update may change (status, updated_at, the open request, the row's status, and naming its agent if none was).
    if (!(await this.taskFileOnlyUpdated(current, rework))) return incomplete('task_edited');
    current.reworkSeal = await this.reworkSeal(current, rework);
    return { status: 'succeeded' };
  }

  /** The task file now, compared with the copy kept before the run: only the fields an update may change differ. */
  private async taskFileOnlyUpdated(current: Going, rework: ReworkSnapshot): Promise<boolean> {
    const kept = path.join(current.workspace, '.situation-board', 'task-runs', 'previous', current.id, current.run.run_id, 'task.md');
    const before = await ownFile(current.workspace, kept, REWORK_MAX_BYTES);
    const after = await ownFile(current.workspace, path.join(current.workspace, 'tasks', 'active', current.id, 'task.md'), REWORK_MAX_BYTES);
    if (!before || !after || sha256(before) !== rework.task_sha) return false;
    // Read for this comparison with YAML's core schema: no value is turned into a date, so an impossible date (June
    // 31, a one-digit month) stays the text written instead of rolling over to a real date. Timestamp fields are then
    // compared by their moment only when they are real dates (isoMoment), otherwise as written.
    const { parseMarkdownAsText } = await import('../utils/markdown');
    const was = parseMarkdownAsText(before.toString('utf-8'));
    const is = parseMarkdownAsText(after.toString('utf-8'));
    if (!was || !is) return false;
    // The open request, now addressed, must carry a real moment.
    const openNow = (Array.isArray(is.data['change_requests']) ? is.data['change_requests'] : [])[rework.open] as Record<string, unknown> | undefined;
    if (!openNow || !isoMoment(openNow['addressed_at'])) return false;
    if (was.content.trimEnd() !== is.content.trimEnd()) return false;
    // The update must have been saved with a real moment (an impossible date would roll over to a later one).
    if (!isoMoment(is.data['updated_at'])) return false;
    const strip = (raw: Record<string, unknown>, base: Record<string, unknown>) => {
      const d: Record<string, unknown> = { ...raw };
      for (const k of ['status', 'updated_at']) delete d[k];
      // Every change request exactly as it was, every field; only the open one's status and addressed_at may change.
      d['change_requests'] = (Array.isArray(raw['change_requests']) ? raw['change_requests'] : []).map((r, i) => {
        if (i !== rework.open || !r || typeof r !== 'object') return r;
        const { status: _s, addressed_at: _a, ...rest } = r as Record<string, unknown>;
        void _s; void _a;
        return rest;
      });
      // Naming the agent is allowed when none was named (missing, null or empty), as the task procedure asks.
      const before = base['preferred_agent'];
      const after = raw['preferred_agent'];
      if ((before === undefined || before === null || before === '') && (after === undefined || after === null || after === '' || (typeof after === 'string' && AGENT_NAME.test(after)))) {
        delete d['preferred_agent'];
      }
      d['deliverables'] = (Array.isArray(raw['deliverables']) ? raw['deliverables'] : []).map((row) => {
        const r = { ...(row as Record<string, unknown>) };
        delete r['status'];
        return r;
      });
      return d;
    };
    const same = (w: Record<string, unknown>, i: Record<string, unknown>) => canonical(strip(w, w)) === canonical(strip(i, w));
    if (!same(was.data, is.data)) return false;
    // And as the app reads it (where an unquoted timestamp becomes a date): a text turned into a date, or the other
    // way round, outside a timestamp field is a change (a title that becomes a date is shown as untitled).
    const { parseMarkdown } = await import('../utils/markdown');
    const wasApp = parseMarkdown(before.toString('utf-8')).data as Record<string, unknown>;
    const isApp = parseMarkdown(after.toString('utf-8')).data as Record<string, unknown>;
    return same(wasApp, isApp);
  }

  /**
   * A digest of everything a rework's success rests on, read from disk twice: both passes must agree, so a change
   * during the reads is caught. A change after the last read cannot be seen by reading files (only by the app
   * controlling the writes, as the planned publish step will).
   */
  private async reworkSeal(current: Going, rework: ReworkSnapshot): Promise<string | null> {
    const first = await this.reworkSealOnce(current, rework);
    if (first === null) return null;
    const second = await this.reworkSealOnce(current, rework);
    return second === first ? first : null;
  }

  private async reworkSealOnce(current: Going, rework: ReworkSnapshot): Promise<string | null> {
    const ws = current.workspace;
    const taskDir = path.join(ws, 'tasks', 'active', current.id);
    const task = await ownFile(ws, path.join(taskDir, 'task.md'), REWORK_MAX_BYTES);
    const file = await ownFile(ws, path.join(ws, ...rework.output.path.split('/')), REWORK_MAX_BYTES);
    const names = await folderNames(ws, path.join(taskDir, 'deliverables'));
    const logs = await logInventory(ws, path.join(taskDir, 'executions'), MAX_LOGS + 1);
    // The kept copies of the previous version too: a success promises them.
    const keptDir = path.join(ws, '.situation-board', 'task-runs', 'previous', current.id, current.run.run_id);
    const keptFile = await ownFile(ws, path.join(keptDir, path.posix.basename(rework.output.path)), REWORK_MAX_BYTES);
    const keptTask = await ownFile(ws, path.join(keptDir, 'task.md'), REWORK_MAX_BYTES);
    if (!task || !file || !names || !logs || !keptFile || !keptTask) return null;
    if (sha256(keptFile) !== rework.output.sha || sha256(keptTask) !== rework.task_sha) return null;
    // The task file read again last: changed during these reads, the seal cannot stand for what was checked.
    const taskAgain = await ownFile(ws, path.join(taskDir, 'task.md'), REWORK_MAX_BYTES);
    if (!taskAgain || sha256(taskAgain) !== sha256(task)) return null;
    return sha256(Buffer.from(JSON.stringify([sha256(task), sha256(file), names, logs, sha256(keptFile), sha256(keptTask)])));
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
    // A call says nothing about whether it worked: no deliverable is tied to it (see onWrite).
    const shown: TaskRunStep = { kind: step.kind };
    current.stepCount += 1;
    current.lastStepAt = new Date().toISOString();
    current.steps = [...current.steps.slice(1 - KEEP_STEPS), shown];
  }

  /** A write the tool reported done: tie it to a deliverable only once its file checks out (confirmedDeliverable). */
  private onWrite(current: Going, target: string): void {
    if (going !== current || current.run.status !== 'running' || current.inspecting >= MAX_INSPECTIONS) return;
    current.inspecting += 1;
    void confirmedDeliverable(current.workspace, current.id, target, current.snapshot.rows.map((r) => r.id)).then((id) => {
      if (!id || going !== current || current.run.status !== 'running') return;
      current.observed = { ...current.observed, [id]: new Date().toISOString() };
    }).finally(() => { current.inspecting -= 1; });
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
    let result = await this.verdict(current, { ...outcome, stopped }).catch((): Pick<TaskRun, 'status' | 'reason' | 'findings'> => ({ status: 'incomplete', reason: 'verify_failed' }));
    if (TaskRunService.testHooks.afterVerdict) await TaskRunService.testHooks.afterVerdict(current.workspace).catch(() => {});
    // A rework's success is checked again right before it is recorded: everything read once more, and what it rests
    // on must be exactly what the first check saw.
    if (current.snapshot.kind === 'rework' && current.snapshot.rework && result.status === 'succeeded') {
      const sealed = current.reworkSeal ?? null;
      const again = await withWorkspacePath(current.workspace, () => this.verify(current, { ...outcome, stopped }))
        .catch((): Pick<TaskRun, 'status' | 'reason' | 'findings'> => ({ status: 'incomplete', reason: 'verify_failed' }));
      if (again.status !== 'succeeded') result = again;
      else if (!sealed || current.reworkSeal !== sealed) result = { status: 'incomplete', reason: 'changed_while_checking' };
    }
    const denials = Array.isArray(outcome.result?.permission_denials) ? outcome.result!.permission_denials! : [];
    const refusedWrites = denials.filter(isRefusedWrite).length;
    const revision = await taskRevision(current.workspace, current.id);
    // A rework says whether its kept copies are intact however it ended (stopped, failed or done): the page promises
    // the previous version only when they are.
    // The last reads before recording. A success: the seal (task file read first and last, the file, both folders and
    // the kept copies) must still be exactly what was checked; it then also stands for the kept copies being intact.
    // Anything else: whether the kept copies are intact, read last.
    let kept: boolean | undefined;
    if (current.snapshot.rework && result.status === 'succeeded') {
      const seal = await this.reworkSeal(current, current.snapshot.rework).catch(() => null);
      if (seal === null || seal !== current.reworkSeal) {
        result = { status: 'incomplete', reason: 'changed_while_checking' };
        kept = await this.keptIntact(current, current.snapshot.rework).catch(() => false);
      } else kept = true;
    } else if (current.snapshot.rework && !current.draft) {
      kept = await this.keptIntact(current, current.snapshot.rework).catch(() => false);
    }
    current.run = {
      ...current.run, ...result, ended_at: new Date().toISOString(), heartbeat_at: new Date().toISOString(),
      refused: denials.length, refused_writes: refusedWrites, turns: typeof outcome.result?.num_turns === 'number' ? outcome.result.num_turns : null,
      ...(revision ? { task_revision: revision } : {}),
      ...(kept !== undefined ? { kept } : {}),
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
    if (current.draft) {
      if (r?.permission_denials?.length) return { status: 'incomplete', reason: 'command_refused' };
      const staged = await finishDraft(current.workspace, current.run.run_id, current.draft, outcome,
        () => !!current.stopRequested || selectedWorkspacePath() !== current.workspace);
      return { status: 'incomplete', reason: staged ? 'draft_ready' : 'verify_failed' };
    }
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
    // Still this task: a task file that now names another task is not this task's result.
    if (data['id'] !== current.id) return incomplete('task_changed');
    if (data['status'] !== 'in_review') return incomplete('not_in_review');
    if (current.snapshot.kind === 'rework' && current.snapshot.rework) return this.verifyRework(current, current.snapshot.rework, data);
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
