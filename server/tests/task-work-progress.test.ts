import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import { TaskService } from '../src/services/taskService';

/** A throwaway fictional workspace; the service reads its path from ESB_WORKSPACE_PATH. */
async function workspace(t: { after: (fn: () => Promise<void> | void) => void }): Promise<string> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'gtd-progress-'));
  const previous = process.env.ESB_WORKSPACE_PATH;
  process.env.ESB_WORKSPACE_PATH = dir;
  t.after(async () => {
    if (previous === undefined) delete process.env.ESB_WORKSPACE_PATH;
    else process.env.ESB_WORKSPACE_PATH = previous;
    await fsp.rm(dir, { recursive: true, force: true });
  });
  await fsp.mkdir(path.join(dir, 'tasks', 'active'), { recursive: true });
  return dir;
}

const at = (iso: string) => new Date(iso);

test('work progress lists the deliverable files and the newest change, without contents, links or dot files', async (t) => {
  const ws = await workspace(t);
  const service = new TaskService();
  const task = await service.createTask({ title: 'Write the fictional plan', deliverables: [{ id: 'DEL-01', status: 'pending' }] } as never);
  const dir = path.join(ws, 'tasks', 'active', task.id);
  await fsp.utimes(path.join(dir, 'task.md'), at('2026-01-01T09:00:00Z'), at('2026-01-01T09:00:00Z'));

  const empty = await service.workProgress(task.id);
  assert.deepEqual(empty.deliverable_files, [], 'no deliverables folder yet reads as no files');
  assert.equal(empty.last_activity_at, '2026-01-01T09:00:00.000Z', 'the task file is the only change');

  await fsp.mkdir(path.join(dir, 'deliverables'), { recursive: true });
  await fsp.mkdir(path.join(dir, 'executions'), { recursive: true });
  await fsp.writeFile(path.join(dir, 'deliverables', 'DEL-01_260101.md'), 'fictional draft');
  await fsp.utimes(path.join(dir, 'deliverables', 'DEL-01_260101.md'), at('2026-01-01T09:10:00Z'), at('2026-01-01T09:10:00Z'));
  await fsp.writeFile(path.join(dir, 'deliverables', '.lock'), '');
  await fsp.writeFile(path.join(dir, 'executions', 'log.md'), 'fictional log');
  await fsp.utimes(path.join(dir, 'executions', 'log.md'), at('2026-01-01T09:20:00Z'), at('2026-01-01T09:20:00Z'));
  const outside = path.join(ws, 'outside.txt');
  await fsp.writeFile(outside, 'not the task\'s');
  await fsp.symlink(outside, path.join(dir, 'deliverables', 'linked.txt'));

  const now = await service.workProgress(task.id);
  assert.deepEqual(now.deliverable_files, [{ name: 'DEL-01_260101.md', modified: '2026-01-01T09:10:00.000Z' }]);
  assert.equal(now.execution_logs, 1);
  assert.equal(now.last_activity_at, '2026-01-01T09:20:00.000Z');
  assert.equal(JSON.stringify(now).includes('fictional draft'), false, 'never a file\'s content');
});

test('work progress refuses a linked folder, so files outside the workspace are never listed', async (t) => {
  const ws = await workspace(t);
  const service = new TaskService();
  const task = await service.createTask({ title: 'Write the fictional plan', deliverables: [{ id: 'DEL-01', status: 'pending' }] } as never);
  const dir = path.join(ws, 'tasks', 'active', task.id);
  const elsewhere = await fsp.mkdtemp(path.join(os.tmpdir(), 'gtd-progress-outside-'));
  t.after(() => fsp.rm(elsewhere, { recursive: true, force: true }));
  await fsp.writeFile(path.join(elsewhere, 'fiction.pdf'), 'outside');
  for (const folder of ['deliverables', 'executions', 'notes']) {
    await fsp.rm(path.join(dir, folder), { recursive: true, force: true });
    await fsp.symlink(elsewhere, path.join(dir, folder), 'dir');
    await assert.rejects(service.workProgress(task.id), /symbolic link/, `a linked ${folder} folder is refused`);
    await fsp.unlink(path.join(dir, folder));
  }
  // An empty linked folder is refused too, not read as "no files".
  const empty = await fsp.mkdtemp(path.join(os.tmpdir(), 'gtd-progress-empty-'));
  t.after(() => fsp.rm(empty, { recursive: true, force: true }));
  await fsp.symlink(empty, path.join(dir, 'deliverables'), 'dir');
  await assert.rejects(service.workProgress(task.id), /symbolic link/);
});

test('work progress refuses a task that is not there', async (t) => {
  await workspace(t);
  await assert.rejects(new TaskService().workProgress('TASK-2026-9999'), /Task not found/);
});
