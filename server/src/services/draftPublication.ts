import { constants, promises as fs } from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { atomicCreate, atomicWrite } from '../utils/atomicWrite';
import { topLevelName, workspaceEntry } from '../utils/files';
import { withWorkspacePath } from './workspace';
import { TaskService } from './taskService';
import { supportsReport } from './draftReport';
import { checkProposedTask } from './proposedTask';
import { hashBytes, inventoryDigest, readOwnedFile, taskInventory, type Entry } from './taskInventory';
import type { PublishInput } from './taskPublishPlan';

type Plan = Extract<Awaited<ReturnType<typeof checkProposedTask>>, { ok: true }>;
type Phase = 'prepared' | 'archived' | 'outputs' | 'log' | 'task' | 'complete';
type Intent = { version: 1; id: string; attempt: string; before: string; after: string };
const changed = () => new Error('The task changed. Review the files before trying again.');
const journalPath = (ws: string, id: string) => path.join(ws, '.situation-board', 'publications', topLevelName(id));
const fingerprint = /^[a-f0-9]{64}$/;

async function flush(file: string) {
  const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try { await handle.sync(); } finally { await handle.close(); }
}

async function saveNew(ws: string, target: string, bytes: Uint8Array, staging: string) {
  await workspaceEntry(ws, target, true);
  await workspaceEntry(ws, staging);
  await atomicCreate(target, Buffer.from(bytes), staging);
  await flush(await workspaceEntry(ws, target));
  await flush(path.dirname(target));
}

function projected(input: PublishInput, plan: Plan) {
  const entries = new Map(input.baseline.entries.map(e => [e.path, e]));
  const staged = new Map(input.staged.map(e => [e.path, e.bytes!]));
  const install = (dest: string, source: string, hash: string) => {
    const bytes = staged.get(source);
    if (!bytes || hashBytes(bytes) !== hash || entries.has(dest)) throw changed();
    entries.set(dest, { path: dest, kind: 'file', bytes });
  };
  for (const dir of plan.directories) entries.set(dir, { path: dir, kind: 'directory' });
  if (plan.archive) {
    const old = entries.get(plan.archive.source);
    if (!old?.bytes || hashBytes(old.bytes) !== plan.archive.sha256 || entries.has(plan.archive.destination)) throw changed();
    entries.delete(old.path);
    entries.set(plan.archive.destination, { ...old, path: plan.archive.destination });
  }
  for (const out of plan.outputs) install(out.destination, out.source, out.sha256);
  install(plan.log.destination, plan.log.destination, plan.log.sha256);
  const beforeMetadata = inventoryDigest([...entries.values()]);
  entries.set('task.md', { path: 'task.md', kind: 'file', bytes: Buffer.from(plan.candidate) });
  const all = [...entries.values()];
  if (all.reduce((n, e) => n + (e.bytes?.length ?? 0), 0) > 64 * 1024 * 1024) throw changed();
  return { entries, beforeMetadata, after: inventoryDigest(all) };
}

async function archiveJournal(ws: string, dir: string, key: string) {
  const finished = await workspaceEntry(ws, path.join(path.dirname(dir), 'history-' + key), true);
  await fs.rename(await workspaceEntry(ws, dir), finished);
  await flush(path.dirname(dir));
}

/** Only for the server's own reviewed, one-shot draft. Never pass a request body.
 * The dashboard lock excludes other dashboard saves. A text editor can still
 * race the last comparison and the atomic replacement of task.md. */
export async function publishDraft(ws: string, draft: PublishInput, candidateSha256: string,
  onPhase?: (phase: Phase) => Promise<void>) {
  const input = structuredClone(draft);
  const id = input.task.id;
  if (process.platform === 'win32' || !/^TASK-\d{4}-\d{4}$/.test(id)) throw changed();
  return withWorkspacePath(ws, () => new TaskService().underTaskLockWithFile(id, async file => {
    if (file.revision !== input.baseline.revision) throw changed();
    for (const row of input.task.rows) {
      if (row.format === 'pdf' && !(await supportsReport(ws, row.template_ref))) throw changed();
    }
    input.current = await taskInventory(ws, id);
    const plan = await checkProposedTask(input);
    if (!plan.ok || plan.candidateSha256 !== candidateSha256) throw changed();
    const target = projected(input, plan);
    const root = path.join(ws, 'tasks', 'active', id);
    const active = journalPath(ws, id);
    const parent = await workspaceEntry(ws, path.dirname(active), true);
    await fs.mkdir(parent, { recursive: true, mode: 0o700 });
    await workspaceEntry(ws, parent);
    // An interrupted attempt blocks a second one until inspected.
    if (await publicationState(ws, id) !== 'none') throw changed();
    const intent: Intent = { version: 1, id, attempt: randomBytes(16).toString('hex'),
      before: inventoryDigest(input.baseline.entries), after: target.after };
    let dir = path.join(parent, 'pending-' + intent.attempt);
    await fs.mkdir(dir, { mode: 0o700 });
    const keep = (name: string, bytes: Uint8Array) => saveNew(ws, path.join(dir, name), bytes, dir);
    const mark = async (phase: Phase) => {
      await keep(phase, Buffer.from('1'));
      await onPhase?.(phase);
    };
    const original = (name: string) => input.baseline.entries.find(e => e.path === name)!.bytes!;
    await keep('intent.json', Buffer.from(JSON.stringify(intent)));
    await keep('original.md', original('task.md'));
    if (plan.archive) await keep('previous', original(plan.archive.source));
    await workspaceEntry(ws, active, true);
    await fs.rename(dir, active);
    dir = active;
    await flush(parent);
    await mark('prepared');
    const check = async (expected: string) => {
      if (inventoryDigest((await taskInventory(ws, id)).entries) !== expected) throw changed();
    };
    await check(intent.before);
    for (const name of plan.directories) await fs.mkdir(await workspaceEntry(ws, path.join(root, name), true));
    const create = async (name: string) => {
      const entry: Entry = target.entries.get(name)!;
      await saveNew(ws, path.join(root, name), entry.bytes!, dir);
    };
    if (plan.archive) {
      await create(plan.archive.destination);
      const source = await workspaceEntry(ws, path.join(root, plan.archive.source));
      const retired = await workspaceEntry(ws, path.join(dir, 'retired'), true);
      if (hashBytes(await readOwnedFile(ws, source, 5 * 1024 * 1024)) !== plan.archive.sha256) throw changed();
      // The original is retained intact. Never unlink a replacement on failure.
      await fs.rename(source, retired);
      await flush(dir);
      await flush(path.dirname(source));
      const moved = await readOwnedFile(ws, retired, 5 * 1024 * 1024);
      if (hashBytes(moved) !== plan.archive.sha256) {
        // A competing edit moved with the original. Put a copy back only if
        // the name is still free, keeping the displaced bytes in the journal.
        await saveNew(ws, source, moved, dir).catch(() => {});
        throw changed();
      }
    }
    await mark('archived');
    for (const out of plan.outputs) await create(out.destination);
    await mark('outputs');
    await create(plan.log.destination);
    await mark('log');
    await check(target.beforeMetadata);
    const task = await workspaceEntry(ws, path.join(root, 'task.md'));
    if (hashBytes(await readOwnedFile(ws, task, 5 * 1024 * 1024)) !== plan.taskSha256) throw changed();
    await atomicWrite(task, plan.candidate);
    await flush(task);
    await flush(root);
    await mark('task');
    await check(intent.after);
    await mark('complete');
    await archiveJournal(ws, dir, intent.attempt);
    return plan.candidateSha256;
  }));
}

/** Inspect only. No replay, deletion, or task edits even when a journal is damaged. */
export async function publicationState(ws: string, id: string) {
  const dir = journalPath(ws, id);
  try {
    await workspaceEntry(ws, dir);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'none' : 'unknown';
  }
  const recovery = ['original.md', 'previous', 'retired'];
  try {
    const data = await readOwnedFile(ws, path.join(dir, 'intent.json'), 2048);
    const intent: Intent = JSON.parse(data.toString());
    if (intent.version !== 1 || intent.id !== id || !fingerprint.test(intent.before)
      || !fingerprint.test(intent.after) || !/^[a-f0-9]{32}$/.test(intent.attempt)) throw changed();
    const now = inventoryDigest((await taskInventory(ws, id)).entries);
    const state = now === intent.after ? 'saved' : now === intent.before ? 'unchanged' : 'partial';
    return { state, attempt: intent.attempt, inventory: now, recovery } as const;
  } catch {
    try {
      const stat = await fs.lstat(await workspaceEntry(ws, dir));
      if (!stat.isDirectory()) return 'unknown';
      const attempt = hashBytes(Buffer.from([stat.dev, stat.ino, stat.ctimeMs].join('-'))).slice(0, 32);
      const inventory = inventoryDigest((await taskInventory(ws, id)).entries);
      return { state: 'damaged', attempt, inventory, recovery } as const;
    } catch { return 'unknown'; }
  }
}

/** The user reviewed the current files and chose to keep them. Preserve every
 * recovery copy and release only the exact attempt and inventory displayed. */
export async function acknowledgePublication(ws: string, id: string, attempt: string, inventory: string) {
  return withWorkspacePath(ws, () => new TaskService().underTaskLockWithFile(id, async () => {
    const observed = await publicationState(ws, id);
    if (typeof observed === 'string' || observed.attempt !== attempt || observed.inventory !== inventory) throw changed();
    await archiveJournal(ws, journalPath(ws, id), attempt);
  }));
}
