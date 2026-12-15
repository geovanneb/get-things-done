import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import { TaskService } from '../src/services/taskService';
import { parseMarkdown } from '../src/utils/markdown';

/** A throwaway fictional workspace; the service reads its path from ESB_WORKSPACE_PATH. */
async function workspace(t: { after: (fn: () => Promise<void> | void) => void }): Promise<string> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'gtd-task-'));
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

test('createTask keeps the optional schema fields it is given (contexts, confidentiality, ...)', async (t) => {
  const ws = await workspace(t);
  const created = await new TaskService().createTask({
    title: 'Quarterly review',
    slug: 'quarterly-review',
    task_type: 'analysis',
    contexts: [{ ref: 'CTX-growth-plan', relevance: 'required' }],
    preferred_agent: 'executive-report-writer',
    confidentiality: 'confidential',
    review_date: '2026-11-20',
    estimated_hours: 0,
  });

  const file = await fsp.readFile(path.join(ws, 'tasks', 'active', created.id, 'task.md'), 'utf-8');
  const data = parseMarkdown(file).data as Record<string, unknown>;
  assert.equal(data.slug, 'quarterly-review');
  assert.equal(data.task_type, 'analysis');
  assert.deepEqual(data.contexts, [{ ref: 'CTX-growth-plan', relevance: 'required' }]);
  assert.equal(data.preferred_agent, 'executive-report-writer');
  assert.equal(data.confidentiality, 'confidential');
  assert.equal(data.review_date, '2026-11-20');
  assert.equal(data.estimated_hours, 0, 'a falsy value like 0 is kept');
  assert.equal(created.confidentiality, 'confidential');
});

test('createTask does not add optional fields that were not given or are null', async (t) => {
  const ws = await workspace(t);
  const created = await new TaskService().createTask({ title: 'Plain task', confidentiality: null, contexts: null });
  const data = parseMarkdown(await fsp.readFile(path.join(ws, 'tasks', 'active', created.id, 'task.md'), 'utf-8')).data as Record<string, unknown>;
  for (const key of ['slug', 'task_type', 'contexts', 'preferred_agent', 'confidentiality', 'review_date', 'estimated_hours']) {
    assert.equal(key in data, false, key);
  }
});


test('concurrent manual and routine task creation reserves distinct folders', async (t) => {
  await workspace(t);
  const service = new TaskService();
  const titles = Array.from({ length: 12 }, (_, i) => `Concurrent task ${i}`);
  const created = await Promise.all(titles.map((title) => service.createTask({ title })));
  assert.equal(new Set(created.map((task) => task.id)).size, titles.length);
  assert.deepEqual((await service.listTasks()).map((task) => task.title).sort(), titles.sort());
});

test('invalid routine markers leave no task folders behind', async (t) => {
  const ws = await workspace(t);
  await assert.rejects(new TaskService().createTask({ title: 'Invalid', routine_ref: '../bad' }), /Invalid routine_ref/);
  assert.deepEqual(await fsp.readdir(path.join(ws, 'tasks', 'active')), []);
});

test('task objectives saved as Markdown remain searchable', async (t) => {
  await workspace(t);
  const service = new TaskService();
  const task = await service.createTask({ title: 'Review brief', body: 'Investigate the fictional zephyrbrief initiative.' });
  assert.deepEqual((await service.listTasks({ search: 'zephyrbrief' })).map((row) => row.id), [task.id]);
  const { SearchService } = await import('../src/services/searchService');
  const search = new SearchService();
  t.after(() => search.reset());
  await search.buildIndex();
  assert.deepEqual((await search.search('zephyrbrief')).map((row) => row.id), [task.id]);
});

test('deleting the newest task keeps its id taken, so the next task gets a new one', async (t) => {
  await workspace(t);
  const service = new TaskService();
  const first = await service.createTask({ title: 'Weekly ops review' });
  await service.deleteTask(first.id);
  const next = await service.createTask({ title: 'Vendor contract renewal' });
  assert.notEqual(next.id, first.id, 'routine receipts and old mentions of the deleted id must not point at the new task');
});

test('a full task save replaces stakeholder references, including when removing the last person', async (t) => {
  await workspace(t);
  const service = new TaskService();
  const task = await service.createTask({ title: 'Planning', stakeholders: [{ ref: 'STK-0001', role: 'reviewer' }] });
  const changed = await service.updateTask(task.id, { ...task, stakeholders: [{ ref: 'STK-0002', role: 'reviewer' }] });
  assert.deepEqual(changed.stakeholder_refs, ['STK-0002']);
  await service.updateTask(task.id, { ...changed, stakeholders: [] });
  assert.deepEqual((await service.getTask(task.id)).stakeholder_refs, []);
  assert.deepEqual(await service.listTasks({ stakeholder_ref: 'STK-0002' }), []);
});

test('a malformed save cannot clear task identity or silently skip its version check', async (t) => {
  await workspace(t);
  const service = new TaskService();
  const task = await service.createTask({ title: 'Planning' });
  const before = await fsp.readFile(task.path!);
  for (const input of [{}, { expected_updated_at: 123 }, [], undefined]) {
    await assert.rejects(service.updateTask(task.id, input as never), { statusCode: 400 });
    assert.deepEqual(await fsp.readFile(task.path!), before);
  }
  await service.updateTask(task.id, { id: null, created_at: null, updated_at: null, schema_version: null, type: null } as never);
  const data = parseMarkdown(await fsp.readFile(task.path!, 'utf8')).data;
  assert.equal(data.id, task.id);
  assert.equal(data.type, 'task');
  assert.equal(data.schema_version, '1.0');
  assert.equal(data.created_at, task.created_at);
  assert.ok(data.updated_at > task.updated_at);
});

test('task allocation ignores unrelated folder names and never emits a five-digit sequence', async (t) => {
  const ws = await workspace(t);
  const service = new TaskService();
  const prefix = `TASK-${new Date().getFullYear()}-`;
  const active = path.join(ws, 'tasks', 'active');
  await fsp.mkdir(path.join(active, prefix + '9999-backup'));
  assert.equal((await service.createTask({ title: 'Planning' })).id, prefix + '0001');
  await fsp.mkdir(path.join(active, prefix + '9999'));
  await assert.rejects(service.createTask({ title: 'Review' }), { statusCode: 409 });
  assert.ok(!(await fsp.readdir(active)).includes(prefix + '10000'));
});

test('a malformed task stays active when archiving fails', async (t) => {
  await workspace(t);
  const service = new TaskService();
  const task = await service.createTask({ title: 'Planning' });
  const broken = '---\ntitle: Draft\ntitle: Duplicate\n---\nNotes';
  await fsp.writeFile(task.path!, broken);
  await assert.rejects(service.archiveTask(task.id));
  assert.equal(await fsp.readFile(task.path!, 'utf8'), broken);
});

for (const area of ['active', 'archive', 'commands']) {
  test(`task operations refuse a linked ${area} directory without writing through it`, async (t) => {
    const ws = await workspace(t);
    const service = new TaskService();
    const task = await service.createTask({ title: 'Planning' });
    const other = await fsp.mkdtemp(path.join(os.tmpdir(), 'gtd-other-'));
    t.after(() => fsp.rm(other, { recursive: true, force: true }));
    const dir = area === 'commands' ? path.join(ws, '.claude', area) : path.join(ws, 'tasks', area);
    await fsp.rename(dir, dir + '-original').catch((err) => { if (err.code !== 'ENOENT') throw err; });
    await fsp.symlink(other, dir, 'junction');
    if (area === 'archive') await assert.rejects(service.archiveTask(task.id), /symbolic link/);
    else if (area === 'active') await assert.rejects(service.createTask({ title: 'Review' }), /symbolic link/);
    else await service.updateTask(task.id, { title: 'Review' });
    assert.deepEqual(await fsp.readdir(other), []);
    if (area === 'archive') assert.equal((await service.getTask(task.id)).status, 'backlog');
  });
}

test('a linked task.md is never returned as task data', { skip: process.platform === 'win32' }, async (t) => {
  const ws = await workspace(t);
  const service = new TaskService();
  const task = await service.createTask({ title: 'Planning' });
  const file = path.join(ws, 'other.md');
  await fsp.rename(task.path!, file);
  await fsp.symlink(file, task.path!);
  assert.deepEqual(await service.listTasks(), []);
  await assert.rejects(service.getTask(task.id), /symbolic link/);
  await assert.rejects(service.getTaskContent(task.id), /symbolic link/);
});

test('search still checks the body when a handwritten description is a number', async (t) => {
  await workspace(t);
  const service = new TaskService();
  const task = await service.createTask({ title: 'Planning' });
  await fsp.writeFile(task.path!, '---\ndescription: 2026\n---\nFictional review');
  assert.deepEqual((await service.listTasks({ search: 'review' })).map((item) => item.id), [task.id]);
});
