import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import { TaskService } from '../src/services/taskService';
import { ownerRecordPath, readOwner } from '../src/services/taskOwner';
import { TASK_OWNER_RECORD } from '../src/services/watcherService';

async function workspace(t: TestContext) {
  const ws = await fsp.mkdtemp(path.join(os.tmpdir(), 'gtd-task-owner-'));
  const previous = process.env.ESB_WORKSPACE_PATH;
  process.env.ESB_WORKSPACE_PATH = ws;
  t.after(async () => {
    if (previous === undefined) delete process.env.ESB_WORKSPACE_PATH;
    else process.env.ESB_WORKSPACE_PATH = previous;
    await fsp.rm(ws, { recursive: true, force: true });
  });
  await fsp.mkdir(path.join(ws, 'tasks', 'active'), { recursive: true });
  const tasks = new TaskService();
  const task = await tasks.createTask({ title: 'Fictional board pack' });
  return { ws, tasks, task };
}

const owned = (err: unknown) => (err as { statusCode?: number }).statusCode === 409
  && (err as { details?: { code?: string } }).details?.code === 'task_owned';

test('two dashboards starting the same task with a slow launcher: one launch, one record', async (t) => {
  const { ws, tasks, task } = await workspace(t);
  let launches = 0;
  const slow = () => new Promise<string>((resolve) => { launches++; setTimeout(() => resolve('opened'), 300); });
  const results = await Promise.allSettled([
    tasks.reserveTask(task.id, { tool: 'claude-code', kind: 'terminal', seen: task.updated_at }, slow),
    tasks.reserveTask(task.id, { tool: 'codex', kind: 'terminal', seen: task.updated_at }, slow),
  ]);
  assert.equal(launches, 1, 'only one assistant was started');
  const won = results.filter((r) => r.status === 'fulfilled');
  const lost = results.filter((r) => r.status === 'rejected');
  assert.equal(won.length, 1);
  assert.equal(lost.length, 1);
  // The second either waited for the first (then saw its record) or gave up waiting for the lock: never launched.
  const reason = (lost[0] as PromiseRejectedResult).reason as { details?: { code?: string } };
  assert.ok(['task_owned', 'task_busy'].includes(reason.details?.code ?? ''), String(reason));
  const state = await readOwner(ws, task.id);
  assert.equal(state.state, 'owned');
  assert.equal(state.state === 'owned' && state.owner.owner_id, (won[0] as PromiseFulfilledResult<{ owner: { owner_id: string } }>).value.owner.owner_id);
});

test('a release sent while the launch is still opening waits for it, and a save stays refused until released', async (t) => {
  const { tasks, task } = await workspace(t);
  let finishLaunch!: () => void;
  const launching = new Promise<void>((resolve) => { finishLaunch = resolve; });
  let launched = false;
  const run = tasks.reserveTask(task.id, { tool: 'claude-code', kind: 'terminal', seen: task.updated_at }, async () => { await launching; launched = true; });
  await new Promise((r) => setTimeout(r, 50));
  // A save from another tab waits behind the launch, then is refused: the assistant now works on the task.
  const save = tasks.updateTask(task.id, { title: 'Edited elsewhere', expected_updated_at: task.updated_at } as never);
  setTimeout(finishLaunch, 100);
  const { owner } = await run;
  assert.equal(launched, true);
  await assert.rejects(save, owned);
  await assert.rejects(tasks.updateTask(task.id, { priority: 'high' }), owned);
  await assert.rejects(tasks.requestChanges(task.id, { feedback: 'x', seen_updated_at: task.updated_at, request_id: 'req-owner-0001' }), owned);
  await assert.rejects(tasks.updateTaskContent(task.id, 'New body'), owned);
  await assert.rejects(tasks.setWaiting(task.id, { waiting: { for: 'A reply', since: '2026-01-01' }, seen_updated_at: task.updated_at }), owned);
  await assert.rejects(tasks.archiveTask(task.id), owned);
  await assert.rejects(tasks.deleteTask(task.id), owned);
  await assert.rejects(tasks.saveTaskFile(task.id, 'notes.txt', Buffer.from('x')), owned);
  await assert.rejects(tasks.whileNotOwned(task.id, async () => 'package'), owned);
  assert.equal((await tasks.getTask(task.id)).title, 'Fictional board pack', 'nothing was written');

  await tasks.releaseTask(task.id, owner.owner_id);
  assert.equal((await tasks.taskOwner(task.id)).state, 'free');
  assert.equal((await tasks.updateTask(task.id, { priority: 'high' })).priority, 'high', 'editing resumes');
});

test('a file attached before the run stays, and cannot be removed while the assistant works', async (t) => {
  const { tasks, task } = await workspace(t);
  await tasks.saveTaskFile(task.id, 'brief.txt', Buffer.from('fictional'));
  const { owner } = await tasks.reserveTask(task.id, { tool: 'claude-code', kind: 'terminal', seen: task.updated_at }, async () => undefined);
  await assert.rejects(tasks.deleteTaskFile(task.id, 'brief.txt'), owned);
  await tasks.releaseTask(task.id, owner.owner_id);
  await tasks.deleteTaskFile(task.id, 'brief.txt');
});

test('a release meant for an earlier run never removes a newer one', async (t) => {
  const { tasks, task } = await workspace(t);
  const first = await tasks.reserveTask(task.id, { tool: 'claude-code', kind: 'terminal', seen: task.updated_at }, async () => undefined);
  await tasks.releaseTask(task.id, first.owner.owner_id);
  const second = await tasks.reserveTask(task.id, { tool: 'codex', kind: 'terminal', seen: (await tasks.getTask(task.id)).updated_at }, async () => undefined);
  // A second tab still showing the first run resumes editing: refused, the newer run stays.
  await assert.rejects(tasks.releaseTask(task.id, first.owner.owner_id), owned);
  const state = await tasks.taskOwner(task.id);
  assert.equal(state.state === 'owned' && state.owner.owner_id, second.owner.owner_id);
  await assert.rejects(tasks.releaseTask(task.id, undefined), (err: { statusCode?: number }) => err.statusCode === 400);
  // A release of a task that has no record is a no-op (two tabs resuming at once).
  await tasks.releaseTask(task.id, second.owner.owner_id);
  await tasks.releaseTask(task.id, second.owner.owner_id);
});

test('a run starts only from the version the user saw', async (t) => {
  const { tasks, task } = await workspace(t);
  const edited = await tasks.updateTask(task.id, { title: 'Saved elsewhere' });
  let launched = false;
  await assert.rejects(
    tasks.reserveTask(task.id, { tool: 'claude-code', kind: 'terminal', seen: task.updated_at }, async () => { launched = true; }),
    (err: { statusCode?: number }) => err.statusCode === 409,
  );
  await assert.rejects(tasks.reserveTask(task.id, { tool: 'claude-code', kind: 'terminal', seen: undefined }, async () => { launched = true; }),
    (err: { statusCode?: number }) => err.statusCode === 400);
  assert.equal(launched, false);
  assert.equal((await tasks.taskOwner(task.id)).state, 'free');
  await tasks.reserveTask(task.id, { tool: 'claude-code', kind: 'terminal', seen: edited.updated_at }, async () => undefined);
});

test('a launch that fails or times out keeps the record: the window may have opened, and only the user can tell', async (t) => {
  const { tasks, task } = await workspace(t);
  await assert.rejects(
    tasks.reserveTask(task.id, { tool: 'claude-code', kind: 'terminal', seen: task.updated_at }, async () => { throw new Error('no terminal'); }),
    (err: { owner?: { owner_id?: string } }) => typeof err.owner?.owner_id === 'string',
  );
  // As after a restart: a fresh service reads the same record from disk, and the task stays paused.
  const again = new TaskService();
  assert.equal((await again.taskOwner(task.id)).state, 'owned');
  await assert.rejects(again.updateTask(task.id, { priority: 'high' }), owned);
});

test('a record that cannot be read keeps the task paused and is never removed by a release', async (t) => {
  const { ws, tasks, task } = await workspace(t);
  const file = path.join(ws, ...ownerRecordPath(task.id).split('/'));
  await fsp.mkdir(path.dirname(file), { recursive: true });
  for (const bad of ['{ not json', '{}', JSON.stringify({ task_id: 'TASK-2026-9999', owner_id: 'a'.repeat(32), kind: 'terminal', tool: 'claude-code', started_at: '2026-01-01T00:00:00.000Z' })]) {
    await fsp.writeFile(file, bad);
    const state = await tasks.taskOwner(task.id);
    assert.equal(state.state, 'unreadable', bad);
    await assert.rejects(tasks.updateTask(task.id, { priority: 'high' }), (err: { details?: { code?: string; unreadable?: string } }) =>
      err.details?.code === 'task_owned' && err.details.unreadable === ownerRecordPath(task.id));
    await assert.rejects(tasks.releaseTask(task.id, 'a'.repeat(32)), owned);
    await assert.rejects(tasks.reserveTask(task.id, { tool: 'claude-code', kind: 'terminal', seen: task.updated_at }, async () => undefined), owned);
    assert.equal(await fsp.readFile(file, 'utf-8'), bad, 'left for the user to repair');
  }
  // A folder or a link where the record belongs is not a free task either.
  await fsp.rm(file);
  const elsewhere = path.join(ws, 'elsewhere.json');
  await fsp.writeFile(elsewhere, '{}');
  await fsp.symlink(elsewhere, file);
  assert.equal((await tasks.taskOwner(task.id)).state, 'unreadable');
});

test('System cleanup leaves a task alone while an assistant works on it', async (t) => {
  const { tasks, task } = await workspace(t);
  await tasks.reserveTask(task.id, { tool: 'claude-code', kind: 'terminal', seen: task.updated_at }, async () => undefined);
  let acted = false;
  const owned = await tasks.underTaskLock(task.id, async (ops) => { if (!ops.owned) acted = true; return ops.owned; });
  assert.equal(owned, true);
  assert.equal(acted, false);
});

test('owner records are reported by the file watcher; other files in that folder are not', () => {
  assert.equal(TASK_OWNER_RECORD.test('/w/.situation-board/task-owners/TASK-2026-0001.json'), true);
  assert.equal(TASK_OWNER_RECORD.test('C:\\w\\.situation-board\\task-owners\\TASK-2026-0001.json'), true);
  assert.equal(TASK_OWNER_RECORD.test('/w/.situation-board/task-owners/TASK-2026-0001.json.tmp'), false);
  assert.equal(TASK_OWNER_RECORD.test('/w/.situation-board/task-owners/other.json'), false);
});

test('a launch still opening past the limit: the lock goes, but its run is not released until the launch settles', async (t) => {
  const { tasks, task } = await workspace(t);
  let settle!: () => void;
  let launches = 0;
  const slow = () => { launches++; return new Promise<void>((resolve) => { settle = resolve; }); };
  let owner = '';
  await assert.rejects(tasks.reserveTask(task.id, { tool: 'claude-code', kind: 'terminal', seen: task.updated_at }, slow, 50),
    (err: { owner?: { owner_id: string }; timedOut?: boolean }) => { owner = err.owner!.owner_id; return err.timedOut === true; });
  // Resume and a second Run while the first window may still open: refused, nothing launched again.
  await assert.rejects(tasks.releaseTask(task.id, owner), (err: { details?: { code?: string } }) => err.details?.code === 'task_starting');
  await assert.rejects(tasks.reserveTask(task.id, { tool: 'claude-code', kind: 'terminal', seen: task.updated_at }, slow, 50), owned);
  assert.equal(launches, 1);
  settle();
  await new Promise((r) => setTimeout(r, 10));
  await tasks.releaseTask(task.id, owner);
  assert.equal((await tasks.taskOwner(task.id)).state, 'free');
});

test('a refused execution package writes nothing: building it happens under the same check', async (t) => {
  const { ws, tasks, task } = await workspace(t);
  await tasks.reserveTask(task.id, { tool: 'claude-code', kind: 'terminal', seen: task.updated_at }, async () => undefined);
  const before = await fsp.readdir(path.join(ws, 'tasks', 'active', task.id));
  let built = false;
  await assert.rejects(tasks.whileNotOwned(task.id, async () => { built = true; }), owned);
  assert.equal(built, false);
  assert.deepEqual(await fsp.readdir(path.join(ws, 'tasks', 'active', task.id)), before);
});

test('a save or a run from an older read is refused when the file changed without a newer timestamp', async (t) => {
  const { ws, tasks, task } = await workspace(t);
  const read = await tasks.getTask(task.id);
  assert.match(read.file_revision ?? '', /^[0-9a-f]{32}$/);
  // An assistant edits the body and leaves updated_at as it was.
  const file = path.join(ws, 'tasks', 'active', task.id, 'task.md');
  await fsp.writeFile(file, (await fsp.readFile(file, 'utf-8')) + '\nWork the assistant wrote.\n');
  const stale = { ...read, title: 'Edited in an old tab', expected_updated_at: read.updated_at, expected_revision: read.file_revision };
  await assert.rejects(tasks.updateTask(task.id, stale as never), (err: { statusCode?: number }) => err.statusCode === 409);
  let launched = false;
  await assert.rejects(tasks.reserveTask(task.id, { tool: 'claude-code', kind: 'terminal', seen: read.updated_at, seenRevision: read.file_revision }, async () => { launched = true; }),
    (err: { statusCode?: number }) => err.statusCode === 409);
  assert.equal(launched, false);
  assert.match(await fsp.readFile(file, 'utf-8'), /Work the assistant wrote/);

  // From a fresh read it saves, the revision is never written into the task, and the answer carries the new one.
  const fresh = await tasks.getTask(task.id);
  const saved = await tasks.updateTask(task.id, { ...fresh, title: 'Edited', expected_updated_at: fresh.updated_at, expected_revision: fresh.file_revision } as never);
  const onDisk = await fsp.readFile(file, 'utf-8');
  assert.doesNotMatch(onDisk, /file_revision|expected_revision/);
  assert.match(onDisk, /Work the assistant wrote/);
  assert.equal(saved.file_revision, (await tasks.getTask(task.id)).file_revision);
});

test('a save answers with the revision of the bytes it wrote, even when another writer replaces them at once', async (t) => {
  const { ws, tasks, task } = await workspace(t);
  const file = path.join(ws, 'tasks', 'active', task.id, 'task.md');
  const read = await tasks.getTask(task.id);
  // Another writer replaces the file right after the save's own write, before the save answers, keeping the timestamp.
  const { FileService } = await import('../src/services/fileService');
  const original = FileService.prototype.writeMarkdown;
  let written = '';
  FileService.prototype.writeMarkdown = async function (this: InstanceType<typeof FileService>, ...args: Parameters<typeof original>) {
    const body = await original.apply(this, args);
    if (args[0] === file) {
      written = await fsp.readFile(file, 'utf-8');
      await fsp.writeFile(file, written + '\nAnother writer.\n');
    }
    return body;
  } as typeof original;
  t.after(() => { FileService.prototype.writeMarkdown = original; });
  const saved = await tasks.updateTask(task.id, { title: 'Saved', expected_updated_at: read.updated_at, expected_revision: read.file_revision } as never);
  FileService.prototype.writeMarkdown = original;
  const { createHash } = await import('node:crypto');
  assert.equal(saved.file_revision, createHash('sha256').update(Buffer.from(written, 'utf-8')).digest('hex').slice(0, 32), 'the revision of what the save wrote');
  await assert.rejects(tasks.updateTask(task.id, { title: 'Again', expected_updated_at: saved.updated_at, expected_revision: saved.file_revision } as never),
    (err: { statusCode?: number }) => err.statusCode === 409);
  assert.match(await fsp.readFile(file, 'utf-8'), /Another writer/);
});

test('a revision that is not text is refused before anything is written or launched', async (t) => {
  const { ws, tasks, task } = await workspace(t);
  const file = path.join(ws, 'tasks', 'active', task.id, 'task.md');
  const before = await fsp.readFile(file);
  const bad = (err: { statusCode?: number }) => err.statusCode === 400;
  await assert.rejects(tasks.updateTask(task.id, { title: 'Stale', expected_updated_at: task.updated_at, expected_revision: 123 } as never), bad);
  await assert.rejects(tasks.updateTask(task.id, { expected_revision: (await tasks.getTask(task.id)).file_revision } as never), bad, 'a revision alone is no edit');
  await assert.rejects(tasks.updateTask(task.id, { file_revision: 'x', expected_updated_at: task.updated_at } as never), bad);
  let launched = false;
  await assert.rejects(tasks.reserveTask(task.id, { tool: 'claude-code', kind: 'terminal', seen: task.updated_at, seenRevision: 123 }, async () => { launched = true; }), bad);
  assert.equal(launched, false);
  assert.equal((await tasks.taskOwner(task.id)).state, 'free');
  assert.deepEqual(await fsp.readFile(file), before);
});
