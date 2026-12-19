import * as fsp from 'fs/promises';
import * as path from 'path';
import { randomBytes } from 'crypto';
import { topLevelName, workspaceEntry, writeWorkspaceFile } from '../utils/files';

/**
 * A task the dashboard started an assistant on (#585 part 3): while this record exists, the dashboard does not change
 * the task (saves, change requests, waiting, archive, delete, files, execution packages), so it never overwrites the
 * assistant's work. The record says only that an assistant was *asked* to work on the task from the dashboard: the
 * app cannot see when a terminal session ends, so nothing releases it automatically (not the task's status, not
 * silence, never a process id). The user releases it on the task page; only the record they saw can be released.
 *
 * Read and written only under the task's lock (TaskService). Lives in `.situation-board/task-owners/`, outside the
 * task's folder, which archiving moves.
 */

export type OwnerTool = 'claude-code' | 'codex' | 'copilot';

export interface TaskOwner {
  task_id: string;
  /** Random; a release names it, so a release meant for an earlier start never removes a newer one. */
  owner_id: string;
  /** `background`: a run the dashboard itself started without a window (#585 part 5); `run_id` names it. */
  kind: 'terminal' | 'editor' | 'background';
  tool: OwnerTool;
  started_at: string;
  run_id?: string;
}

/** What the record says: no record, a readable one, or one that cannot be read (treated as owned, never as free). */
export type OwnerState = { state: 'free' } | { state: 'owned'; owner: TaskOwner } | { state: 'unreadable'; file: string };

const TOOLS: readonly OwnerTool[] = ['claude-code', 'codex', 'copilot'];
const OWNER_ID = /^[0-9a-f]{32}$/;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;

/** The record's path, relative to the workspace with "/" (shown in the repair message for an unreadable one). */
export function ownerRecordPath(id: string): string {
  return `.situation-board/task-owners/${topLevelName(id)}.json`;
}

async function recordFile(ws: string, id: string): Promise<string> {
  return workspaceEntry(ws, path.join(ws, ...ownerRecordPath(id).split('/')), true);
}

function parse(text: string, id: string): TaskOwner | null {
  let v: unknown;
  try { v = JSON.parse(text); } catch { return null; }
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const r = v as Record<string, unknown>;
  if (r['task_id'] !== id) return null;
  if (typeof r['owner_id'] !== 'string' || !OWNER_ID.test(r['owner_id'])) return null;
  if (r['kind'] !== 'terminal' && r['kind'] !== 'editor' && r['kind'] !== 'background') return null;
  if (typeof r['tool'] !== 'string' || !TOOLS.includes(r['tool'] as OwnerTool)) return null;
  if (typeof r['started_at'] !== 'string' || !ISO.test(r['started_at'])) return null;
  // A background run names its run; nothing else may carry one.
  if (r['kind'] === 'background' ? typeof r['run_id'] !== 'string' || !OWNER_ID.test(r['run_id']) : r['run_id'] !== undefined) return null;
  const owner: TaskOwner = { task_id: id, owner_id: r['owner_id'], kind: r['kind'], tool: r['tool'] as OwnerTool, started_at: r['started_at'] };
  if (r['kind'] === 'background') owner.run_id = r['run_id'] as string;
  return owner;
}

/** The task's record. Only a confirmed absence is free: a linked, unreadable or malformed record is not. */
export async function readOwner(ws: string, id: string): Promise<OwnerState> {
  let file: string;
  try {
    file = await recordFile(ws, id);
  } catch {
    return { state: 'unreadable', file: ownerRecordPath(id) };
  }
  let text: string;
  try {
    const st = await fsp.lstat(file);
    if (!st.isFile()) return { state: 'unreadable', file: ownerRecordPath(id) };
    text = await fsp.readFile(file, 'utf-8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { state: 'free' };
    return { state: 'unreadable', file: ownerRecordPath(id) };
  }
  const owner = parse(text, id);
  return owner ? { state: 'owned', owner } : { state: 'unreadable', file: ownerRecordPath(id) };
}

/** A new record for the task (the caller holds the task's lock and has seen it free). */
export async function writeOwner(ws: string, id: string, tool: OwnerTool, kind: TaskOwner['kind'], now = new Date(), runId?: string): Promise<TaskOwner> {
  const owner: TaskOwner = { task_id: id, owner_id: randomBytes(16).toString('hex'), kind, tool, started_at: now.toISOString() };
  if (kind === 'background') {
    if (!runId || !OWNER_ID.test(runId)) throw new Error('A background run needs its run id.');
    owner.run_id = runId;
  }
  await writeWorkspaceFile(ws, path.join(ws, ...ownerRecordPath(id).split('/')), `${JSON.stringify(owner, null, 2)}\n`);
  return owner;
}

/** Removes the record (the caller holds the task's lock and has checked it is the one the user saw). */
export async function removeOwner(ws: string, id: string): Promise<void> {
  const file = await recordFile(ws, id);
  await fsp.unlink(file).catch((err: NodeJS.ErrnoException) => { if (err.code !== 'ENOENT') throw err; });
}
