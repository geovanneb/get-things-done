import { hasTextInSample, TEXT_SAMPLE_BYTES } from '../utils/textOutput';
import * as path from 'path';
import { constants, promises as fsp } from 'fs';
import { WorkspaceService } from './workspace';
import { topLevelName, workspaceEntry } from '../utils/files';
import { parseMarkdown } from '../utils/markdown';
import { timestampFromFilename } from './executionLog';
import { checkOfficeHandle } from '../utils/officeEncryption';

/**
 * A basic, read-only check of a task's finished work, for the task page when the task is in review: is every listed
 * deliverable marked complete, with a real, non-empty file in the task's `deliverables/` folder, of the right type by
 * a basic check; which run log is the latest; are change requests still open. Works for runs started anywhere. It
 * never changes a file, never blocks anything, and returns fixed codes only: no file contents, no absolute paths,
 * no raw errors. It checks files, not their content, and it cannot tell whether the work was redone for the latest
 * feedback: it says when the latest dated run log is older than that feedback, nothing more.
 */

/** Formats it knows; any other format is reported as unverified, never echoed. */
const KNOWN_FORMATS = ['pdf', 'pptx', 'docx', 'xlsx', 'md', 'html', 'txt'] as const;
type KnownFormat = (typeof KNOWN_FORMATS)[number];
const TEXT_FORMATS = new Set<KnownFormat>(['md', 'html', 'txt']);
/** The folder inside the ZIP package that each Office format keeps its content in. */
const OFFICE_FOLDER: Partial<Record<KnownFormat, string>> = { docx: 'word/', pptx: 'ppt/', xlsx: 'xl/' };
const ZIP = Buffer.from([0x50, 0x4b, 0x03, 0x04]);
const PDF = Buffer.from('%PDF-');
/**
 * How much of a PDF's end is read for its trailer. A PDF ends with `startxref`, the byte offset and `%%EOF`, usually
 * followed by at most a line break; some writers add a little padding, so a short window is enough.
 */
const PDF_TAIL_BYTES = 2048;
const PDF_TRAILER = /(?:^|[\r\n])startxref[ \t]*(?:\r\n|\r|\n)[ \t]*\d+[ \t]*(?:\r\n|\r|\n)[ \t]*%%EOF\s*$/;
/** How much of the end of a ZIP is read to find its central directory's entry names (a few entries are enough). */
const TAIL_BYTES = 64 * 1024;
const ID = /^[A-Za-z0-9_-]{1,40}$/;
/** Task statuses the app writes; any other text is returned as `unknown`, never echoed. */
const STATUSES = new Set(['backlog', 'ready', 'in_progress', 'blocked', 'review', 'in_review', 'approved', 'done', 'archived']);
/** Opened read-only, never through a link, and without waiting on a pipe or device put in a file's place. */
const OPEN_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

export type OutputFinding =
  | { code: 'no_rows' }
  | { code: 'not_complete'; deliverable: string }
  | { code: 'no_file_path'; deliverable: string }
  | { code: 'link_unverified'; deliverable: string }
  | { code: 'file_missing'; deliverable: string; format: KnownFormat | null }
  | { code: 'file_empty'; deliverable: string; format: KnownFormat | null }
  | { code: 'wrong_format'; deliverable: string; format: KnownFormat }
  /** Starts like a PDF but has no complete trailer (`startxref` and `%%EOF` at its end): cut short or only a header. */
  | { code: 'pdf_damaged'; deliverable: string }
  | { code: 'format_unverified'; deliverable: string; format: KnownFormat | null }
  | { code: 'office_encrypted'; deliverable: string }
  | { code: 'unreadable'; deliverable: string }
  | { code: 'open_change_requests'; count: number }
  | { code: 'unknown_change_requests'; count: number }
  | { code: 'no_run_log' }
  | { code: 'log_before_feedback' };

export interface OutputCheck {
  /** The task's status as read for this check; the page shows the result only when it matches what it shows. */
  status: string;
  /** The task's `updated_at` as read for this check (ISO), so the page can tell a result for an older save. */
  updated_at: string | null;
  /**
   * A short fingerprint of what was checked (each row's id, status, file link and format as stored, see inputsFingerprint), so the page
   * can tell a result for other inputs even when the task has no `updated_at`. Not a secret and not a security check.
   */
  inputs: string;
  /** The deliverable ids checked, in order (cancelled ones left out), for the page to match against its own. */
  deliverables: string[];
  findings: OutputFinding[];
  /** The latest run log: its date, or null when it has none in its name; null as a whole when there is no log. */
  latest_log: { at: string | null } | null;
}

const workspaceService = new WorkspaceService();

/** A deliverable's id as shown, or its position when the id is missing or unusual (never echoed as written). */
const label = (d: Record<string, unknown>, i: number) => (typeof d['id'] === 'string' && ID.test(d['id']) ? d['id'] : `#${i + 1}`);
const knownFormat = (value: unknown): KnownFormat | null =>
  typeof value === 'string' && (KNOWN_FORMATS as readonly string[]).includes(value.toLowerCase()) ? value.toLowerCase() as KnownFormat : null;
/** FNV-1a (32 bit) over each row's id, status, link and stored format (a read never rewrites it); the page computes the same (ui/src/utils/outputCheck.ts). */
export function inputsFingerprint(rows: Array<[string, unknown, unknown, unknown]>): string {
  const text = rows.map((r) => r.map((v) => (typeof v === 'string' ? v : '')).join('\u0001')).join('\u0002');
  let hash = 0x811c9dc5;
  for (const ch of Buffer.from(text, 'utf-8')) hash = Math.imul(hash ^ ch, 0x01000193) >>> 0;
  return hash.toString(16).padStart(8, '0');
}
const isoDate = (value: unknown): string | null => {
  const time = value instanceof Date ? value.getTime() : typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isFinite(time) ? new Date(time).toISOString() : null;
};
const isError = (err: unknown, ...codes: string[]) => codes.includes((err as NodeJS.ErrnoException)?.code ?? '');

export async function checkTaskOutputs(id: string): Promise<OutputCheck> {
  const ws = workspaceService.getWorkspacePath();
  const name = topLevelName(id);
  const taskDir = path.join(ws, 'tasks', 'active', name);
  // Active tasks only, and no linked part anywhere on the way.
  const taskFile = await workspaceEntry(ws, path.join(taskDir, 'task.md')).catch((err) => {
    if (isError(err, 'ENOENT', 'ENOTDIR')) throw Object.assign(new Error(`Task not found: ${id}`), { status: 404 });
    throw err;
  });
  const { data } = parseMarkdown(await readRegularFile(taskFile));
  return checkOutputView(data, (file, row, format) => checkFile(ws, path.join(taskDir, 'deliverables'), file, row, format),
    () => latestLog(ws, path.join(taskDir, 'executions')));
}

/** The same metadata checks for a workspace and a proposed view. No implicit disk fallback. */
export async function checkOutputView(
  task: Record<string, unknown>,
  inspect: (filePath: string, row: string, format: KnownFormat | null) => Promise<OutputFinding[]>,
  readLog: () => Promise<OutputCheck['latest_log']>,
): Promise<OutputCheck> {
  const findings: OutputFinding[] = [];

  const rows = (Array.isArray(task['deliverables']) ? task['deliverables'] : [])
    .map((d, i) => ({ d: (d && typeof d === 'object' ? d : {}) as Record<string, unknown>, i }))
    .filter(({ d }) => d['status'] !== 'cancelled');
  if (!rows.length) findings.push({ code: 'no_rows' });

  for (const { d, i } of rows) {
    const deliverable = label(d, i);
    if (d['status'] !== 'complete') { findings.push({ code: 'not_complete', deliverable }); continue; }
    const filePath = d['file_path'];
    if (typeof filePath !== 'string' || !filePath.trim()) { findings.push({ code: 'no_file_path', deliverable }); continue; }
    findings.push(...await inspect(filePath, deliverable, knownFormat(d['format'])));
  }

  // Change requests: open ones, and any whose state is not one the app writes.
  const requests = Array.isArray(task['change_requests']) ? task['change_requests'] as Array<Record<string, unknown>> : [];
  const open = requests.filter((r) => r && r['status'] === 'open').length;
  const unknown = requests.filter((r) => !r || (r['status'] !== 'open' && r['status'] !== 'addressed')).length;
  if (open) findings.push({ code: 'open_change_requests', count: open });
  if (unknown) findings.push({ code: 'unknown_change_requests', count: unknown });

  // The latest run log, dated by its name only (a file's modified time can be touched, so it never counts).
  const latest = await readLog();
  if (!latest) findings.push({ code: 'no_run_log' });
  // A date the reader returns as text (quoted) or as a Date (unquoted YAML timestamp).
  const feedback = requests.map((r) => {
    const at = r ? r['requested_at'] : undefined;
    return at instanceof Date ? at.getTime() : typeof at === 'string' ? Date.parse(at) : NaN;
  }).filter((t) => Number.isFinite(t));
  if (latest && feedback.length) {
    const last = Math.max(...feedback);
    if (latest.at === null || Date.parse(latest.at) < last) findings.push({ code: 'log_before_feedback' });
  }

  return {
    status: typeof task['status'] === 'string' && STATUSES.has(task['status']) ? task['status'] : 'unknown',
    updated_at: isoDate(task['updated_at']),
    inputs: inputsFingerprint(rows.map(({ d, i }) => [label(d, i), d['status'], d['file_path'], d['format']])),
    deliverables: rows.map(({ d, i }) => label(d, i)),
    findings,
    latest_log: latest,
  };
}

/** The checks for one complete deliverable's file. */
export function textFindings(sample: Uint8Array, deliverable: string, format: KnownFormat): OutputFinding[] {
  return hasTextInSample(sample) ? [] : [{ code: 'file_empty', deliverable, format }];
}

async function checkFile(ws: string, deliverablesDir: string, filePath: string, deliverable: string, format: KnownFormat | null): Promise<OutputFinding[]> {
  // Workspace-relative, with no absolute part and no parent step, and below this task's deliverables/ folder as
  // written; anything else is not verified (it may be fine, but this check does not follow it).
  const parts = filePath.replace(/\\/g, '/').split('/');
  if (path.isAbsolute(filePath) || /^[A-Za-z]:/.test(filePath) || parts.some((p) => p === '..' || p === '.' || p === '')) {
    return [{ code: 'link_unverified', deliverable }];
  }
  const full = path.join(ws, ...parts);
  const rel = path.relative(deliverablesDir, full);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return [{ code: 'link_unverified', deliverable }];
  let entry: string;
  try {
    entry = await workspaceEntry(ws, full);
  } catch (err) {
    if (isError(err, 'ENOENT', 'ENOTDIR')) return [{ code: 'file_missing', deliverable, format }];
    // A link on the way is not followed; a folder it may not read is unreadable, not a wrong link.
    return [{ code: /symbolic link/.test((err as Error)?.message ?? '') ? 'link_unverified' : 'unreadable', deliverable }];
  }
  let handle: fsp.FileHandle | undefined;
  try {
    // Only a regular file is opened: never a pipe, socket or device, which could hold the request.
    if (!(await fsp.lstat(entry)).isFile()) return [{ code: 'link_unverified', deliverable }];
    handle = await fsp.open(entry, OPEN_FLAGS);
    const stat = await handle.stat();
    if (!stat.isFile()) return [{ code: 'link_unverified', deliverable }];
    if (stat.size === 0) return [{ code: 'file_empty', deliverable, format }];
    const ext = path.extname(entry).slice(1).toLowerCase();
    if (!format) return [{ code: 'format_unverified', deliverable, format: null }];
    if (ext !== format) return [{ code: 'wrong_format', deliverable, format }];
    const head = await read(handle, 0, 8);
    if (format === 'pdf') {
      if (!head.subarray(0, 5).equals(PDF)) return [{ code: 'wrong_format', deliverable, format }];
      // A basic structure check, not a parse: the trailer every complete PDF ends with. It catches a file that is only
      // a header or was cut short; it cannot tell whether the pages show the intended content.
      const tail = (await read(handle, Math.max(0, stat.size - PDF_TAIL_BYTES), Math.min(stat.size, PDF_TAIL_BYTES))).toString('latin1');
      // The last thing in the file: `startxref` on its own line, the cross-reference offset, then `%%EOF`.
      return PDF_TRAILER.test(tail) ? [] : [{ code: 'pdf_damaged', deliverable }];
    }
    if (TEXT_FORMATS.has(format)) {
      const sample = await read(handle, 0, Math.min(stat.size, TEXT_SAMPLE_BYTES));
      return textFindings(sample, deliverable, format);
    }
    const folder = OFFICE_FOLDER[format];
    if (folder) {
      if (!head.subarray(0, 4).equals(ZIP)) {
        // A compound file: an encrypted package (sensitivity labels, passwords) or something else.
        return (await checkOfficeHandle(handle, stat.size)) === 'encrypted' ? [{ code: 'office_encrypted', deliverable }] : [{ code: 'wrong_format', deliverable, format }];
      }
      const tail = (await read(handle, Math.max(0, stat.size - TAIL_BYTES), Math.min(stat.size, TAIL_BYTES))).toString('latin1');
      const found = Object.entries(OFFICE_FOLDER).filter(([, f]) => tail.includes(f!)).map(([k]) => k);
      if (found.length === 1 && found[0] === format) return [];
      if (found.length === 1) return [{ code: 'wrong_format', deliverable, format }];
      return [{ code: 'format_unverified', deliverable, format }];
    }
    return [];
  } catch {
    return [{ code: 'unreadable', deliverable }];
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

/** A regular file's text, opened as above; anything else is refused. */
async function readRegularFile(file: string): Promise<string> {
  if (!(await fsp.lstat(file)).isFile()) throw Object.assign(new Error('Task file is not a regular file'), { status: 400 });
  const handle = await fsp.open(file, OPEN_FLAGS);
  try {
    if (!(await handle.stat()).isFile()) throw Object.assign(new Error('Task file is not a regular file'), { status: 400 });
    return await handle.readFile('utf-8');
  } finally {
    await handle.close().catch(() => undefined);
  }
}

async function read(handle: fsp.FileHandle, position: number, length: number): Promise<Buffer> {
  const buffer = Buffer.alloc(length);
  const { bytesRead } = await handle.read(buffer, 0, length, position);
  return buffer.subarray(0, bytesRead);
}

/**
 * A run log's date from its name: the forms the execution log reader knows (`2026-12-01T10-00-00Z.md`, ...) and the
 * one the app itself writes, with milliseconds (`2026-12-01T10-00-00-123Z.md`). Null when the name has no date.
 */
export function logDate(name: string): string | null {
  const ms = name.match(/^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z\.md$/);
  if (ms) {
    const parsed = Date.parse(`${ms[1]}T${ms[2]}:${ms[3]}:${ms[4]}.${ms[5]}Z`);
    return Number.isNaN(parsed) ? null : new Date(parsed).toISOString();
  }
  return timestampFromFilename(name, '') || null;
}

/** The newest non-empty `.md` log in the task's own `executions/` folder: dated by its name, or undated. */
async function latestLog(ws: string, dir: string): Promise<{ at: string | null } | null> {
  const full = await workspaceEntry(ws, dir).catch((err) => {
    if (isError(err, 'ENOENT', 'ENOTDIR')) return null;
    throw err;
  });
  if (!full) return null;
  // A folder it may not read fails the check, rather than reading as "no run log".
  const entries = await fsp.readdir(full, { withFileTypes: true });
  let best: { at: string | null } | null = null;
  for (const e of entries) {
    if (!e.isFile() || !e.name.endsWith('.md') || e.name.startsWith('.')) continue;
    const stat = await fsp.lstat(path.join(full, e.name)).catch((err) => {
      if (isError(err, 'ENOENT')) return null; // removed while listing
      throw err;
    });
    if (!stat?.isFile() || stat.size === 0) continue;
    const at = logDate(e.name);
    if (!best || (at && (best.at === null || at > best.at))) best = { at };
  }
  return best;
}
