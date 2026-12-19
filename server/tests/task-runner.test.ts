import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import { mkdirSync, rmSync } from 'node:fs';
import { AgentRunnerService, accountFingerprint, type AgentRunnerAdapter, type RunLimits, type RunOutcome, type StopReason } from '../src/services/agentRunner';
import { TaskRunService, TASK_LIMITS } from '../src/services/taskRunner';
import { TaskService } from '../src/services/taskService';
import { readOwner } from '../src/services/taskOwner';
import { readTaskRun, writeTaskRun } from '../src/services/taskRunRecord';
import { stringifyMarkdown, parseMarkdown } from '../src/utils/markdown';

const ID = 'TASK-2026-0001';
const posix = { skip: process.platform === 'win32' };

/** A throwaway fictional workspace with one task ready to run in the background. */
async function workspace(t: { after: (fn: () => Promise<void> | void) => void }, overrides: Record<string, unknown> = {}, body = 'Write a short fictional plan.'): Promise<string> {
  const dir = await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), 'gtd-taskrun-')));
  const previous = process.env.ESB_WORKSPACE_PATH;
  process.env.ESB_WORKSPACE_PATH = dir;
  t.after(async () => {
    if (previous === undefined) delete process.env.ESB_WORKSPACE_PATH;
    else process.env.ESB_WORKSPACE_PATH = previous;
    await fsp.rm(dir, { recursive: true, force: true });
  });
  await fsp.mkdir(path.join(dir, '.claude', 'commands'), { recursive: true });
  await fsp.writeFile(path.join(dir, '.claude', 'commands', 'gtd-task.md'), 'Fictional command.\n');
  for (const [slug, format] of [['brief', 'md'], ['page', 'html'], ['deck', 'pptx']]) {
    await fsp.mkdir(path.join(dir, 'outputs', 'templates', slug!), { recursive: true });
    await fsp.writeFile(path.join(dir, 'outputs', 'templates', slug!, 'output.md'), stringifyMarkdown('Fictional template.', { id: slug, name: slug, format }));
  }
  await writeTask(dir, { status: 'backlog', deliverables: [{ id: 'DEL-01', template_ref: 'brief', format: 'md', status: 'pending' }], ...overrides }, body);
  return dir;
}

async function writeTask(ws: string, data: Record<string, unknown>, body = 'Write a short fictional plan.'): Promise<void> {
  const dir = path.join(ws, 'tasks', 'active', ID);
  await fsp.mkdir(dir, { recursive: true });
  await fsp.writeFile(path.join(dir, 'task.md'), stringifyMarkdown(body, {
    schema_version: '1.0', type: 'task', id: ID, title: 'Fictional plan', priority: 'medium',
    created_at: '2026-06-01T00:00:00.000Z', updated_at: '2026-06-01T00:00:00.000Z', ...data,
  }));
}

/** What the page would send: the task version it read and the account it showed. */
async function seen(fake: ReturnType<typeof fakeAdapter>) {
  const task = await new TaskService().getTask(ID) as unknown as { updated_at: string; file_revision: string };
  return { seen: task.updated_at, seenRevision: task.file_revision, account: fake.fingerprint };
}

/** An adapter that runs nothing: the test plays the assistant and decides when and how the run ends. */
function fakeAdapter(options: { beforeStatus?: () => Promise<void>; stuck?: boolean; onStart?: () => void } = {}) {
  const runs: { prompt: string; limits?: RunLimits; done: (o: RunOutcome) => void; alive: boolean; step?: (s: import('../src/services/runSteps').RunStep) => void; write?: (target: string) => void }[] = [];
  const stops: StopReason[] = [];
  const status = { id: 'fake', label: 'Fake tool', installed: true, logged_in: true, trusted: true, problems: [] as { code: 'not_logged_in'; message: string }[], account: { email: 'someone@example.com', organization: null, plan: 'pro' }, config_folder: null };
  const adapter: AgentRunnerAdapter = {
    id: 'fake', label: 'Fake tool',
    status: async () => { await options.beforeStatus?.(); return { ...status }; },
    start: (_ws, prompt, done, _gate, onStep, _key, limits, onWrite) => {
      const run = { prompt, limits, done, alive: true, step: onStep, write: onWrite };
      runs.push(run);
      options.onStart?.();
      return {
        pid: null,
        alive: () => run.alive,
        stop: async (reason) => {
          stops.push(reason);
          // `stuck`: what the run started ignores the stop and stays.
          if (options.stuck) return;
          run.alive = false;
          done({ exit_code: null, result: null, stderr: '', stopped: reason, cleanup: 'verified' });
        },
      };
    },
  };
  return { adapter, runs, stops, status, fingerprint: accountFingerprint(status) };
}

const success: RunOutcome = { exit_code: 0, result: { subtype: 'success', num_turns: 20, permission_denials: [] }, stderr: '', cleanup: 'verified' };

async function eventually(check: () => Promise<boolean> | boolean, ms = 4000): Promise<boolean> {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 20))) if (await check()) return true;
  return check();
}
const idle = () => eventually(() => !AgentRunnerService.busy() && TaskRunService.going() === null);

/** Plays a run that did the work: a deliverable file, the task in review and complete, a run log. */
async function doTheWork(ws: string, options: { file?: boolean; log?: boolean } = {}): Promise<void> {
  const dir = path.join(ws, 'tasks', 'active', ID);
  const filePath = `tasks/active/${ID}/deliverables/DEL-01_260601.md`;
  if (options.file !== false) {
    await fsp.mkdir(path.join(dir, 'deliverables'), { recursive: true });
    await fsp.writeFile(path.join(ws, filePath), '# Fictional plan\n\nDone.\n');
  }
  if (options.log !== false) {
    await fsp.mkdir(path.join(dir, 'executions'), { recursive: true });
    await fsp.writeFile(path.join(dir, 'executions', `${new Date().toISOString().replace(/:/g, '-').replace(/\.\d{3}Z$/, 'Z')}.md`), 'Fictional log.\n');
  }
  const raw = parseMarkdown(await fsp.readFile(path.join(dir, 'task.md'), 'utf-8'));
  const data = raw.data as Record<string, unknown>;
  await writeTask(ws, { ...data, status: 'in_review', updated_at: new Date().toISOString(), deliverables: [{ id: 'DEL-01', template_ref: 'brief', format: 'md', status: 'complete', file_path: filePath }] }, raw.content);
}

test('a task that cannot run in the background is refused with its reason, and nothing is claimed or written', posix, async (t) => {
  const cases: Array<[string, Record<string, unknown>, string, string?]> = [
    ['format', { deliverables: [{ id: 'DEL-01', template_ref: 'deck', format: 'pptx', status: 'pending' }] }, 'format'],
    ['status', { status: 'in_progress' }, 'status'],
    ['rework', { change_requests: [{ id: 'CR-1', requested_at: '2026-06-01T00:00:00.000Z', feedback: 'Shorter.', status: 'open' }] }, 'rework'],
    ['fill_file', { deliverables: [{ id: 'DEL-01', fill_file: 'form.docx', format: 'docx', status: 'pending' }] }, 'fill_file'],
    ['cancelled', { deliverables: [{ id: 'DEL-01', template_ref: 'brief', format: 'md', status: 'pending' }, { id: 'DEL-02', template_ref: 'brief', format: 'md', status: 'cancelled' }] }, 'cancelled_rows'],
    ['no rows', { deliverables: [] }, 'no_deliverables'],
    ['duplicate id', { deliverables: [{ id: 'DEL-01', template_ref: 'brief', format: 'md', status: 'pending' }, { id: 'del-01', template_ref: 'brief', format: 'md', status: 'pending' }] }, 'bad_row'],
    ['format mismatch', { deliverables: [{ id: 'DEL-01', template_ref: 'page', format: 'md', status: 'pending' }] }, 'format_mismatch'],
    ['meeting', {}, 'meeting', 'See [@Weekly sync](/meetings/MQ-2026-0001).'],
  ];
  for (const [label, overrides, code, body] of cases) {
    const ws = await workspace(t, overrides, body);
    const fake = fakeAdapter();
    const service = new TaskRunService(fake.adapter);
    const input = await seen(fake);
    await assert.rejects(service.start(ID, input), (err: Error & { details?: { code?: string } }) => err.details?.code === code, label);
    assert.equal(fake.runs.length, 0, `${label}: nothing launched`);
    assert.deepEqual(await readOwner(ws, ID), { state: 'free' }, `${label}: nothing claimed`);
    assert.equal(await readTaskRun(ws, ID), null, `${label}: no run record`);
    assert.ok(await idle(), `${label}: the slot is free again`);
  }
  // Work already there: a file in deliverables/.
  const ws = await workspace(t);
  await fsp.mkdir(path.join(ws, 'tasks', 'active', ID, 'deliverables'), { recursive: true });
  await fsp.writeFile(path.join(ws, 'tasks', 'active', ID, 'deliverables', 'old.md'), 'earlier');
  const fake = fakeAdapter();
  await assert.rejects(new TaskRunService(fake.adapter).start(ID, await seen(fake)), (err: Error & { details?: { code?: string } }) => err.details?.code === 'existing_work');
});

test('a background run starts the workspace\'s own command with the task limits, claims the task, and succeeds only from the files', posix, async (t) => {
  const ws = await workspace(t);
  const fake = fakeAdapter();
  const service = new TaskRunService(fake.adapter);
  const started = await service.start(ID, await seen(fake));
  assert.equal(started.status, 'running');
  assert.equal(fake.runs[0]!.prompt, `/gtd-task ${ID}`, 'exactly what the user would type');
  assert.deepEqual(fake.runs[0]!.limits, TASK_LIMITS);
  const owner = await readOwner(ws, ID);
  assert.equal(owner.state === 'owned' && owner.owner.kind, 'background');
  assert.equal(owner.state === 'owned' && owner.owner.run_id, started.run_id);
  // While it goes the dashboard changes nothing on the task, and resuming is refused.
  await assert.rejects(new TaskService().updateTask(ID, { title: 'Other' } as never), /paused/);
  await assert.rejects(new TaskService().releaseTask(ID, owner.state === 'owned' ? owner.owner.owner_id : '', true), (err: Error & { details?: { code?: string } }) => err.details?.code === 'task_run_going');

  await doTheWork(ws);
  fake.runs[0]!.alive = false;
  fake.runs[0]!.done(success);
  assert.ok(await idle(), 'the run ended');
  const run = await service.get(ID);
  assert.equal(run?.status, 'succeeded', JSON.stringify(run));
  assert.deepEqual(await readOwner(ws, ID), { state: 'free' }, 'released once it ended and its tree is gone');
});

test('a clean exit without the work is "incomplete", never success', posix, async (t) => {
  const ws = await workspace(t);
  const fake = fakeAdapter();
  const service = new TaskRunService(fake.adapter);
  await service.start(ID, await seen(fake));
  await doTheWork(ws, { file: false });
  fake.runs[0]!.done(success);
  assert.ok(await idle());
  const run = await service.get(ID);
  assert.equal(run?.status, 'incomplete');
  assert.equal(run?.reason, 'file_old');

  // A refused write also keeps it from success, even if everything else looks done.
  const ws2 = await workspace(t);
  const fake2 = fakeAdapter();
  const service2 = new TaskRunService(fake2.adapter);
  await service2.start(ID, await seen(fake2));
  await doTheWork(ws2);
  fake2.runs[0]!.done({ ...success, result: { ...success.result!, permission_denials: [{ tool_name: 'Write' }] } });
  assert.ok(await idle());
  assert.equal((await service2.get(ID))?.reason, 'writes_refused');
});

test('a refused command, or any other refused step, keeps a run from success even when the files look done', posix, async (t) => {
  // Bash (a converter, a script), an unknown tool, a refusal in a shape it does not know, and a refusal field that is
  // not a list: each ends the run as incomplete with command_refused. Nothing of the refused step is kept or shown.
  const denials: unknown[] = [
    [{ tool_name: 'Bash', tool_input: { command: 'weasyprint report.html report.pdf' } }],
    [{ tool_name: 'SomeNewTool' }],
    ['refused'],
    [{ tool_name: { toString: 0 } }],
    { tool_name: 'Bash' },
    null,
  ];
  for (const permission_denials of denials) {
    const ws = await workspace(t);
    const fake = fakeAdapter();
    const service = new TaskRunService(fake.adapter);
    await service.start(ID, await seen(fake));
    await doTheWork(ws);
    fake.runs[0]!.done({ ...success, result: { ...success.result!, permission_denials: permission_denials as never } });
    assert.ok(await idle());
    const run = await service.get(ID);
    assert.equal(run?.status, 'incomplete', JSON.stringify(permission_denials));
    assert.equal(run?.reason, 'command_refused', JSON.stringify(permission_denials));
    assert.ok(!JSON.stringify(run).includes('weasyprint'), 'the refused command is never kept');
  }
  // A refused write still says so in its own words.
  const ws = await workspace(t);
  const fake = fakeAdapter();
  const service = new TaskRunService(fake.adapter);
  await service.start(ID, await seen(fake));
  await doTheWork(ws);
  fake.runs[0]!.done({ ...success, result: { ...success.result!, permission_denials: [{ tool_name: 'Bash' }, { tool_name: 'Edit' }] } });
  assert.ok(await idle());
  assert.equal((await service.get(ID))?.reason, 'writes_refused');
});

test('one slot: a task run refuses while an analysis goes, and an analysis asked for during a task run waits for it', posix, async (t) => {
  const ws = await workspace(t);
  const cu = path.join(ws, 'context-updates', 'CU-2026-0001');
  await fsp.mkdir(path.join(cu, 'materials'), { recursive: true });
  await fsp.writeFile(path.join(cu, 'update.md'), stringifyMarkdown('', { id: 'CU-2026-0001', status: 'ready', title: 'Fictional', source_date: '2026-10-28', created_at: '2026-10-28T00:00:00.000Z' }));
  const fake = fakeAdapter();
  const runner = new AgentRunnerService(fake.adapter);
  const tasks = new TaskRunService(fake.adapter);

  await tasks.start(ID, await seen(fake));
  const analysis = await runner.startAnalysis('CU-2026-0001');
  assert.equal(analysis.status, 'queued', 'waits behind the task run');
  assert.deepEqual(AgentRunnerService.queued(), ['CU-2026-0001']);
  fake.runs[0]!.done({ exit_code: 1, result: null, stderr: '', cleanup: 'verified' });
  assert.ok(await eventually(() => fake.runs.length === 2), 'the analysis starts once the task run ended');
  assert.equal(fake.runs[1]!.prompt, '/gtd-context-analyze CU-2026-0001');
  await assert.rejects(tasks.start(ID, await seen(fake)), (err: Error & { details?: { code?: string } }) => err.details?.code === 'busy');
  fake.runs[1]!.done({ exit_code: 1, result: null, stderr: '' });
  assert.ok(await idle());
});

test('Stop ends only the run the page saw; the task is released once it is gone', posix, async (t) => {
  const ws = await workspace(t);
  const fake = fakeAdapter();
  const service = new TaskRunService(fake.adapter);
  const run = await service.start(ID, await seen(fake));
  await assert.rejects(service.cancel(ID, 'f'.repeat(32)), (err: Error & { details?: { code?: string } }) => err.details?.code === 'not_going');
  const after = await service.cancel(ID, run.run_id);
  assert.equal(after?.status, 'cancelled');
  assert.deepEqual(fake.stops, ['cancelled']);
  assert.deepEqual(await readOwner(ws, ID), { state: 'free' });
});

test('while the clean-up is not confirmed the task stays claimed and the slot taken; then it is released', posix, async (t) => {
  const ws = await workspace(t);
  const fake = fakeAdapter();
  const service = new TaskRunService(fake.adapter);
  await service.start(ID, await seen(fake));
  fake.runs[0]!.done({ exit_code: 1, result: null, stderr: '', cleanup: 'uncertain' });
  await new Promise((r) => setTimeout(r, 300));
  assert.equal((await service.get(ID))?.status, 'ending');
  assert.equal((await readOwner(ws, ID)).state, 'owned', 'still claimed');
  assert.ok(AgentRunnerService.busy(), 'still holds the slot');
  fake.runs[0]!.alive = false;
  assert.ok(await idle(10_000), 'released once the tree is gone');
  assert.deepEqual(await readOwner(ws, ID), { state: 'free' });
  assert.equal((await service.get(ID))?.status, 'failed');
});

test('the start is refused, with nothing claimed, when the version or the account the page saw changed', posix, async (t) => {
  const ws = await workspace(t);
  const fake = fakeAdapter();
  const service = new TaskRunService(fake.adapter);
  const input = await seen(fake);
  await assert.rejects(service.start(ID, { ...input, account: 'a'.repeat(64) }), (err: Error & { details?: { code?: string } }) => err.details?.code === 'account_changed');
  await assert.rejects(service.start(ID, { ...input, seenRevision: 'old' }), (err: Error & { details?: { code?: string } }) => err.details?.code === 'changed');
  await assert.rejects(service.start(ID, { ...input, seenRevision: undefined }), /Say which version/);
  assert.equal(fake.runs.length, 0);
  assert.deepEqual(await readOwner(ws, ID), { state: 'free' });
  assert.ok(await idle());
});

test('an interrupted background run is never resumed by itself: resuming editing needs an explicit recovery', posix, async (t) => {
  const ws = await workspace(t);
  const service = new TaskService();
  // A record left by a run whose dashboard stopped long ago (stale, no process), with its claim.
  const { writeOwner } = await import('../src/services/taskOwner');
  const runId = 'b'.repeat(32);
  const owner = await writeOwner(ws, ID, 'claude-code', 'background', new Date(), runId);
  const old = '2026-06-01T00:00:00.000Z';
  await writeTaskRun(ws, { task_id: ID, run_id: runId, status: 'running', started_at: old, ended_at: null, heartbeat_at: old, pid: null });
  const view = await new TaskRunService(fakeAdapter().adapter).get(ID);
  assert.deepEqual([view?.status, view?.reason], ['failed', 'shutdown'], 'said as interrupted, not as running');
  await assert.rejects(service.releaseTask(ID, owner.owner_id), (err: Error & { details?: { code?: string } }) => err.details?.code === 'task_run_interrupted');
  // A fresh record (another dashboard's run) is refused even as a recovery.
  const now = new Date().toISOString();
  await writeTaskRun(ws, { task_id: ID, run_id: runId, status: 'running', started_at: now, ended_at: null, heartbeat_at: now, pid: null });
  await assert.rejects(service.releaseTask(ID, owner.owner_id, true), (err: Error & { details?: { code?: string } }) => err.details?.code === 'task_run_going');
  await writeTaskRun(ws, { task_id: ID, run_id: runId, status: 'running', started_at: old, ended_at: null, heartbeat_at: old, pid: null });
  await service.releaseTask(ID, owner.owner_id, true);
  assert.deepEqual(await readOwner(ws, ID), { state: 'free' });
});

test('the run record and the live view carry only ids, states, times, counts and codes: never paths or text', posix, async (t) => {
  const ws = await workspace(t);
  const fake = fakeAdapter();
  const service = new TaskRunService(fake.adapter);
  await service.start(ID, await seen(fake));
  fake.runs[0]!.step?.({ kind: 'write', path: `tasks/active/${ID}/deliverables/DEL-01_secret-plan.md` });
  fake.runs[0]!.step?.({ kind: 'read', path: 'context/company/private-note/note.md' });
  const live = await service.get(ID);
  // A call proves no save: no deliverable is tied to it (only a confirmed write is, as `saved`).
  assert.deepEqual(live?.steps, [{ kind: 'write' }, { kind: 'read' }]);
  fake.runs[0]!.done({ exit_code: 1, result: { subtype: 'error', is_error: true, result: 'Fictional secret reply text' }, stderr: 'secret stderr', cleanup: 'verified' });
  assert.ok(await idle());
  const saved = await fsp.readFile(path.join(ws, '.situation-board', 'task-runs', `${ID}.json`), 'utf-8');
  assert.ok(!/secret|context\/|tasks\//.test(saved), saved);
  assert.deepEqual(Object.keys(JSON.parse(saved)).sort(), ['ended_at', 'heartbeat_at', 'pid', 'reason', 'refused', 'refused_writes', 'run_id', 'started_at', 'status', 'task_id', 'task_revision', 'turns']);
});


test('an analysis whose clean-up is not confirmed keeps the slot: no task starts beside what is left', posix, async (t) => {
  const ws = await workspace(t);
  const cu = path.join(ws, 'context-updates', 'CU-2026-0001');
  await fsp.mkdir(path.join(cu, 'materials'), { recursive: true });
  await fsp.writeFile(path.join(cu, 'update.md'), stringifyMarkdown('', { id: 'CU-2026-0001', status: 'ready', title: 'Fictional', source_date: '2026-10-28', created_at: '2026-10-28T00:00:00.000Z' }));
  const fake = fakeAdapter();
  const runner = new AgentRunnerService(fake.adapter);
  const tasks = new TaskRunService(fake.adapter);
  await runner.startAnalysis('CU-2026-0001');
  fake.runs[0]!.done({ exit_code: 1, result: null, stderr: '', cleanup: 'uncertain' });
  await new Promise((r) => setTimeout(r, 300));
  assert.ok(AgentRunnerService.busy(), 'the slot is still held');
  await assert.rejects(tasks.start(ID, await seen(fake)), (err: Error & { details?: { code?: string } }) => err.details?.code === 'busy');
  fake.runs[0]!.alive = false;
  assert.ok(await idle(10_000), 'freed once it is gone');
  assert.equal(fake.runs.length, 1, 'never two launches');
});

test('a run another dashboard keeps fresh, for any task, blocks a start here', posix, async (t) => {
  const ws = await workspace(t);
  const now = new Date().toISOString();
  await writeTaskRun(ws, { task_id: 'TASK-2026-0002', run_id: 'a'.repeat(32), status: 'running', started_at: now, ended_at: null, heartbeat_at: now, pid: null });
  const fake = fakeAdapter();
  await assert.rejects(new TaskRunService(fake.adapter).start(ID, await seen(fake)), (err: Error & { details?: { code?: string } }) => err.details?.code === 'running_elsewhere');
  assert.equal(fake.runs.length, 0);
  assert.deepEqual(await readOwner(ws, ID), { state: 'free' });
});

test('Stop while the start is being checked: it never launches and nothing stays claimed', posix, async (t) => {
  const ws = await workspace(t);
  const holder: { service?: TaskRunService } = {};
  const fake = fakeAdapter({ beforeStatus: async () => {
    const view = await holder.service!.get(ID);
    void holder.service!.cancel(ID, view!.run_id).catch(() => {});
    await new Promise((r) => setTimeout(r, 50));
  } });
  const service = new TaskRunService(fake.adapter);
  holder.service = service;
  await assert.rejects(service.start(ID, await seen(fake)), (err: Error & { details?: { code?: string } }) => err.details?.code === 'stopped');
  assert.equal(fake.runs.length, 0, 'never launched');
  assert.deepEqual(await readOwner(ws, ID), { state: 'free' });
  assert.ok(await idle());
});

test('eligibility fails closed: a file in place of a folder, hidden work, a row without its format, another task\'s file', posix, async (t) => {
  const code = async (ws: string) => {
    const fake = fakeAdapter();
    try { await new TaskRunService(fake.adapter).eligibility(ws, ID); return 'ok'; } catch (err) { return (err as { details?: { code?: string } }).details?.code; }
  };
  const a = await workspace(t);
  await fsp.writeFile(path.join(a, 'tasks', 'active', ID, 'deliverables'), 'not a folder');
  assert.equal(await code(a), 'existing_work');
  const b = await workspace(t);
  await fsp.mkdir(path.join(b, 'tasks', 'active', ID, 'executions'), { recursive: true });
  await fsp.writeFile(path.join(b, 'tasks', 'active', ID, 'executions', '.hidden-log.md'), 'earlier');
  assert.equal(await code(b), 'existing_work');
  const c = await workspace(t, { deliverables: [{ id: 'DEL-01', template_ref: 'brief', status: 'pending' }] });
  assert.equal(await code(c), 'format_mismatch');
  const d = await workspace(t, { id: 'TASK-2026-0099' });
  assert.equal(await code(d), 'not_found');
  const e = await workspace(t);
  const outside = await fsp.mkdtemp(path.join(os.tmpdir(), 'gtd-taskrun-outside-'));
  t.after(() => fsp.rm(outside, { recursive: true, force: true }));
  await fsp.symlink(outside, path.join(e, 'tasks', 'active', ID, 'deliverables'), 'dir');
  assert.equal(await code(e), 'existing_work', 'a linked folder is refused, its path never said');
});

test('a run that swaps a row\'s template or format is not a success', posix, async (t) => {
  const ws = await workspace(t);
  const fake = fakeAdapter();
  const service = new TaskRunService(fake.adapter);
  await service.start(ID, await seen(fake));
  await doTheWork(ws);
  const file = path.join(ws, 'tasks', 'active', ID, 'task.md');
  const raw = parseMarkdown(await fsp.readFile(file, 'utf-8'));
  const data = raw.data as Record<string, unknown>;
  await writeTask(ws, { ...data, deliverables: [{ ...(data['deliverables'] as Array<Record<string, unknown>>)[0], template_ref: 'page', format: 'html' }] }, raw.content);
  fake.runs[0]!.done(success);
  assert.ok(await idle());
  assert.equal((await service.get(ID))?.reason, 'rows_changed');
});

test('a success is said as an earlier run once the task changed since', posix, async (t) => {
  const ws = await workspace(t);
  const fake = fakeAdapter();
  const service = new TaskRunService(fake.adapter);
  await service.start(ID, await seen(fake));
  await doTheWork(ws);
  fake.runs[0]!.done(success);
  assert.ok(await idle());
  assert.equal((await service.get(ID))?.earlier, false);
  await writeTask(ws, { status: 'backlog', deliverables: [{ id: 'DEL-01', template_ref: 'brief', format: 'md', status: 'pending' }] });
  const later = await service.get(ID);
  assert.deepEqual([later?.status, later?.earlier], ['succeeded', true]);
});

test('a shutdown before the clean-up is confirmed leaves the task claimed and the run "ending", never free to resume', posix, async (t) => {
  const ws = await workspace(t);
  const fake = fakeAdapter({ stuck: true });
  const service = new TaskRunService(fake.adapter);
  await service.start(ID, await seen(fake));
  // The run ends with something left, and stop() cannot end it.
  const run = fake.runs[0]!;
  run.done({ exit_code: 1, result: null, stderr: '', cleanup: 'uncertain' });
  await new Promise((r) => setTimeout(r, 100));
  await AgentRunnerService.stopAll();
  assert.ok(await eventually(() => TaskRunService.going() === null, 10_000), 'the dashboard stops');
  const record = await readTaskRun(ws, ID);
  assert.equal(record?.status, 'ending');
  const owner = await readOwner(ws, ID);
  assert.equal(owner.state, 'owned', 'still claimed');
  await assert.rejects(new TaskService().releaseTask(ID, owner.state === 'owned' ? owner.owner.owner_id : '', true), (err: Error & { details?: { code?: string } }) => err.details?.code === 'task_run_going');
  run.alive = false;
});

test('the workspace\'s run lease: another dashboard\'s live lease refuses a start here; a dead one does not', posix, async (t) => {
  const ws = await workspace(t);
  const file = path.join(ws, '.situation-board', 'run-slot.json');
  await fsp.mkdir(path.dirname(file), { recursive: true });
  await fsp.writeFile(file, JSON.stringify({ holder: 'TASK-2026-0002', lease_id: 'a'.repeat(32), heartbeat_at: new Date().toISOString(), pid: null }));
  const fake = fakeAdapter();
  const service = new TaskRunService(fake.adapter);
  await assert.rejects(service.start(ID, await seen(fake)), (err: Error & { details?: { code?: string } }) => err.details?.code === 'running_elsewhere');
  assert.equal(fake.runs.length, 0);
  // Stale, with no process left: free.
  await fsp.writeFile(file, JSON.stringify({ holder: 'TASK-2026-0002', lease_id: 'a'.repeat(32), heartbeat_at: '2026-06-01T00:00:00.000Z', pid: null }));
  const run = await service.start(ID, await seen(fake));
  assert.equal(run.status, 'running');
  assert.equal(JSON.parse(await fsp.readFile(file, 'utf-8')).holder, ID, 'the lease is ours now');
  await service.cancel(ID, run.run_id);
  assert.ok(await idle());
  assert.equal(await fsp.readFile(file, 'utf-8').catch(() => null), null, 'given back once it ended');
  // A lease that cannot be read blocks (never read as free).
  await fsp.writeFile(file, '{not json');
  await assert.rejects(service.start(ID, await seen(fake)), (err: Error & { details?: { code?: string } }) => err.details?.code === 'lease_unreadable');
});

test('an analysis whose clean-up is not confirmed keeps the workspace lease on disk until it is gone', posix, async (t) => {
  const ws = await workspace(t);
  const cu = path.join(ws, 'context-updates', 'CU-2026-0001');
  await fsp.mkdir(path.join(cu, 'materials'), { recursive: true });
  await fsp.writeFile(path.join(cu, 'update.md'), stringifyMarkdown('', { id: 'CU-2026-0001', status: 'ready', title: 'Fictional', source_date: '2026-10-28', created_at: '2026-10-28T00:00:00.000Z' }));
  const file = path.join(ws, '.situation-board', 'run-slot.json');
  const fake = fakeAdapter();
  await new AgentRunnerService(fake.adapter).startAnalysis('CU-2026-0001');
  assert.equal(JSON.parse(await fsp.readFile(file, 'utf-8')).holder, 'CU-2026-0001');
  fake.runs[0]!.done({ exit_code: 1, result: null, stderr: '', cleanup: 'uncertain' });
  await new Promise((r) => setTimeout(r, 300));
  assert.ok(await fsp.readFile(file, 'utf-8').catch(() => null), 'still leased while something may be left');
  fake.runs[0]!.alive = false;
  assert.ok(await idle(10_000));
  assert.ok(await eventually(async () => (await fsp.readFile(file, 'utf-8').catch(() => null)) === null), 'given back once gone');
});

test('a background claim whose run record is missing is never resumed past (it may have launched)', posix, async (t) => {
  const ws = await workspace(t);
  const { writeOwner } = await import('../src/services/taskOwner');
  const owner = await writeOwner(ws, ID, 'claude-code', 'background', new Date(), 'f'.repeat(32));
  await assert.rejects(new TaskService().releaseTask(ID, owner.owner_id, true), (err: Error & { details?: { code?: string } }) => err.details?.code === 'task_run_unreadable');
});

test('a dashboard whose lease another took over meanwhile never launches (task and analysis)', posix, async (t) => {
  const ws = await workspace(t);
  const cu = path.join(ws, 'context-updates', 'CU-2026-0001');
  await fsp.mkdir(path.join(cu, 'materials'), { recursive: true });
  await fsp.writeFile(path.join(cu, 'update.md'), stringifyMarkdown('', { id: 'CU-2026-0001', status: 'ready', title: 'Fictional', source_date: '2026-10-28', created_at: '2026-10-28T00:00:00.000Z' }));
  const file = path.join(ws, '.situation-board', 'run-slot.json');
  // While this dashboard checks the runner (after it took the lease), another one takes the lease over.
  const takeOver = async () => {
    await fsp.writeFile(file, JSON.stringify({ holder: 'TASK-2026-0002', lease_id: 'b'.repeat(32), heartbeat_at: new Date().toISOString(), pid: null }));
  };
  const fake = fakeAdapter({ beforeStatus: takeOver });
  await assert.rejects(new TaskRunService(fake.adapter).start(ID, await seen(fake)), (err: Error & { details?: { code?: string } }) => err.details?.code === 'lease_lost');
  assert.equal(fake.runs.length, 0, 'the task never launched');
  assert.deepEqual(await readOwner(ws, ID), { state: 'free' }, 'its claim removed');
  assert.equal(JSON.parse(await fsp.readFile(file, 'utf-8')).holder, 'TASK-2026-0002', 'the other dashboard keeps its lease');
  assert.ok(await idle());

  await fsp.unlink(file);
  const fake2 = fakeAdapter({ beforeStatus: takeOver });
  await assert.rejects(new AgentRunnerService(fake2.adapter).startAnalysis('CU-2026-0001'), /Another dashboard started a run here/);
  assert.equal(fake2.runs.length, 0, 'the analysis never launched');
  assert.equal(JSON.parse(await fsp.readFile(file, 'utf-8')).holder, 'TASK-2026-0002');
  assert.ok(await idle());
});


test('a failure right after launch (the lease cannot be written) stops the run but frees nothing until it is gone', posix, async (t) => {
  const ws = await workspace(t);
  const cu = path.join(ws, 'context-updates', 'CU-2026-0001');
  await fsp.mkdir(path.join(cu, 'materials'), { recursive: true });
  await fsp.writeFile(path.join(cu, 'update.md'), stringifyMarkdown('', { id: 'CU-2026-0001', status: 'ready', title: 'Fictional', source_date: '2026-10-28', created_at: '2026-10-28T00:00:00.000Z' }));
  const file = path.join(ws, '.situation-board', 'run-slot.json');
  // Right after the process starts, the lease file cannot be written any more (a folder in its place).
  const breakLease = () => { rmSync(file, { force: true }); mkdirSync(path.join(file, 'x'), { recursive: true }); };
  const fixLease = async () => { await fsp.rm(file, { recursive: true, force: true }); };

  for (const kind of ['task', 'analysis'] as const) {
    const fake = fakeAdapter({ stuck: true, onStart: breakLease });
    const start = kind === 'task'
      ? new TaskRunService(fake.adapter).start(ID, await seen(fake))
      : new AgentRunnerService(fake.adapter).startAnalysis('CU-2026-0001');
    await assert.rejects(start, undefined, `${kind}: the start reports the failure`);
    assert.equal(fake.runs.length, 1, `${kind}: launched once`);
    assert.deepEqual(fake.stops, ['cancelled'], `${kind}: and asked to stop`);
    assert.ok(AgentRunnerService.busy(), `${kind}: the slot is still held`);
    if (kind === 'task') assert.equal((await readOwner(ws, ID)).state, 'owned', 'the task is still claimed');
    const other = fakeAdapter();
    await assert.rejects(new TaskRunService(other.adapter).start(ID, await seen(other)), undefined, `${kind}: a second start is refused`);
    assert.equal(other.runs.length, 0);
    // It ends, and is confirmed gone: everything is released.
    await fixLease();
    fake.runs[0]!.alive = false;
    fake.runs[0]!.done({ exit_code: null, result: null, stderr: '', stopped: 'cancelled', cleanup: 'verified' });
    assert.ok(await idle(), `${kind}: released once gone`);
    if (kind === 'task') assert.deepEqual(await readOwner(ws, ID), { state: 'free' });
  }
});

test('a deliverable row shows only a confirmed save of its own file: its id and when, never a path or a name', posix, async (t) => {
  const ws = await workspace(t);
  const fake = fakeAdapter();
  const service = new TaskRunService(fake.adapter);
  await service.start(ID, await seen(fake));
  const run = fake.runs[0]!;
  const dir = path.join(ws, 'tasks', 'active', ID, 'deliverables');
  await fsp.mkdir(dir, { recursive: true });
  // A call alone (not confirmed): a step with no deliverable.
  run.step?.({ kind: 'write', path: `tasks/active/${ID}/deliverables/DEL-01_secret-name.md` });
  let view = await service.get(ID);
  assert.deepEqual(view?.steps?.at(-1), { kind: 'write' }, 'no deliverable on an unconfirmed call');
  assert.deepEqual(view?.saved ?? [], []);
  // A confirmed write of a file that is not there yet: nothing.
  run.write?.(path.join(dir, 'DEL-01_secret-name.md'));
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual((await service.get(ID))?.saved ?? [], []);
  // The file is there and the write was confirmed: the row's id and a time.
  await fsp.writeFile(path.join(dir, 'DEL-01_secret-name.md'), 'secret content');
  run.write?.(path.join(dir, 'DEL-01_secret-name.md'));
  assert.ok(await eventually(async () => ((await service.get(ID))?.saved ?? []).length === 1));
  view = await service.get(ID);
  assert.equal(view?.saved?.[0]?.deliverable_id, 'DEL-01');
  assert.ok(!Number.isNaN(Date.parse(view?.saved?.[0]?.observed_at ?? '')));
  const text = JSON.stringify(view);
  for (const leak of ['secret-name', 'secret content', 'deliverables/', ws]) assert.ok(!text.includes(leak), `the view never carries ${leak}`);
  const record = await fsp.readFile(path.join(ws, '.situation-board', 'task-runs', `${ID}.json`), 'utf-8');
  assert.ok(!record.includes('secret-name') && !record.includes('DEL-01_'), 'the saved record carries no file name');
  run.alive = false;
  run.done({ exit_code: 1, result: null, stderr: '', cleanup: 'verified' });
  assert.ok(await idle());
});

test('a review-first run stages text for a separate decision, never edits task files itself', posix, async t => {
  const { previewDraft, decideDraft } = await import('../src/services/taskDraft');
  const ws = await workspace(t);
  const fake = fakeAdapter();
  const service = new TaskRunService(fake.adapter);
  const start = await seen(fake);
  await service.start(ID, { ...start, draft: true });
  const job = fake.runs[0]!;
  assert.equal(job.limits?.draft, true);
  assert.match(job.prompt, /draft procedure v2/);
  job.done({ ...success, result: { ...success.result!, is_error: false,
    result: JSON.stringify({ files: [{ id: 'DEL-01', name: 'plan.md', text: '# Draft' }], log: 'Prepared' }) } });
  assert.ok(await idle());
  const draft = await previewDraft(ws, ID);
  assert.ok(draft);
  assert.equal((await service.get(ID))?.reason, 'draft_ready');
  assert.equal((await seen(fake)).seenRevision, start.seenRevision);
  await assert.rejects(service.start(ID, start));
  await decideDraft(ws, ID, draft.run, draft.token, draft.candidateSha256, 'publish');
  assert.equal((await new TaskService().getTask(ID)).status, 'in_review');
});

test('a refused step, missing telemetry or a malformed result never opens a preview', posix, async t => {
  const { previewDraft } = await import('../src/services/taskDraft');
  const ws = await workspace(t);
  const fake = fakeAdapter();
  const service = new TaskRunService(fake.adapter);
  for (const denials of [undefined, [{}], []]) {
    await service.start(ID, { ...await seen(fake), draft: true });
    fake.runs.at(-1)!.done({ ...success, result: { ...success.result!, is_error: false, permission_denials: denials, result: '{}' } });
    assert.ok(await idle());
    assert.equal(await previewDraft(ws, ID), null);
  }
});

test('draft rework and discard leave the task and the original version untouched', posix, async t => {
  const { previewDraft, decideDraft } = await import('../src/services/taskDraft');
  const { inventoryDigest, taskInventory } = await import('../src/services/taskInventory');
  const ws = await workspace(t, {
    status: 'in_progress', deliverables: [{ id: 'DEL-01', template_ref: 'brief', format: 'md', status: 'complete',
      file_path: 'tasks/active/' + ID + '/deliverables/old.md' }],
    change_requests: [{ id: 'CR-1', request_id: 'once', requested_at: '2026-06-01T00:00:00.000Z', feedback: 'Longer', status: 'open' }],
  });
  const folder = path.join(ws, 'tasks', 'active', ID, 'deliverables');
  await fsp.mkdir(folder);
  await fsp.writeFile(path.join(folder, 'old.md'), 'Old');
  const before = inventoryDigest((await taskInventory(ws, ID)).entries);
  const fake = fakeAdapter();
  const service = new TaskRunService(fake.adapter);
  await service.start(ID, { ...await seen(fake), kind: 'rework', draft: true });
  fake.runs[0]!.done({ ...success, result: { ...success.result!, is_error: false,
    result: JSON.stringify({ files: [{ id: 'DEL-01', name: 'new.md', text: 'New' }], log: 'Draft only' }) } });
  assert.ok(await idle());
  const draft = await previewDraft(ws, ID);
  assert.ok(draft);
  await decideDraft(ws, ID, draft.run, draft.token, draft.candidateSha256, 'discard');
  assert.equal(inventoryDigest((await taskInventory(ws, ID)).entries), before);
  await assert.rejects(fsp.access(path.join(ws, '.situation-board/task-runs/previous')));
});

test('unsupported draft formats refuse before starting a session', posix, async t => {
  await workspace(t, { deliverables: [{ id: 'DEL-01', template_ref: 'deck', format: 'pptx', status: 'pending' }] });
  const fake = fakeAdapter();
  await assert.rejects(new TaskRunService(fake.adapter).start(ID, { ...await seen(fake), draft: true }));
  assert.equal(fake.runs.length, 0);
});

test('only an explicit desktop draft renders a PDF and publishes the exact reviewed bytes', posix, async t => {
  const { setReportRenderer } = await import('../src/services/draftReport');
  const { previewDraft, decideDraft } = await import('../src/services/taskDraft');
  const ws = await workspace(t, { deliverables: [{ id: 'DEL-01', template_ref: 'OUT-executive-document', format: 'pdf', status: 'pending' }] });
  const rel = 'outputs/templates/executive-document/output.md';
  await fsp.mkdir(path.dirname(path.join(ws, rel)));
  const template = await fsp.readFile(path.resolve(__dirname, '../../templates/workspace', rel));
  await fsp.writeFile(path.join(ws, rel), template);
  const fake = fakeAdapter();
  const service = new TaskRunService(fake.adapter);
  const input = await seen(fake);
  await assert.rejects(service.start(ID, { ...input, draft: true }));
  let calls = 0;
  const bytes = Buffer.from('%PDF-1.7\nfictional fixture\nstartxref\n1\n%%EOF\n');
  setReportRenderer(async () => { calls++; return bytes; });
  t.after(() => setReportRenderer(undefined));
  await assert.rejects(service.start(ID, input));
  await assert.rejects(service.eligibility(ws, ID, {
    id: ID, status: 'backlog', deliverables: [{ id: 'DEL-01', template_ref: 'OUT-executive-document',
      format: 'pdf', status: 'pending', file_path: 'previous.pdf' }],
  }, true), { details: { code: 'format', format: 'PDF' } });
  await fsp.appendFile(path.join(ws, rel), 'custom');
  await assert.rejects(service.start(ID, { ...input, draft: true }));
  await fsp.writeFile(path.join(ws, rel), template);
  assert.equal(calls, 0);
  await service.start(ID, { ...input, draft: true });
  const job = fake.runs[0]!;
  assert.match(job.prompt, /procedure v3/);
  job.done({ ...success, result: { ...success.result!, is_error: false,
    result: JSON.stringify({ files: [{ id: 'DEL-01', name: 'brief.pdf', blocks: [
      { kind: 'title', text: 'Report' }, { kind: 'paragraph', text: 'Progress' },
    ] }], log: 'Prepared' }) } });
  assert.ok(await idle());
  const draft = await previewDraft(ws, ID);
  assert.ok(draft);
  assert.equal(calls, 1);
  const item = draft.files[0];
  assert.ok('pdf' in item);
  assert.deepEqual(Buffer.from(item.pdf, 'base64'), bytes);
  await decideDraft(ws, ID, draft.run, draft.token, draft.candidateSha256, 'publish');
  assert.deepEqual(await fsp.readFile(path.join(ws, 'tasks/active', ID, item.path)), bytes);
  assert.equal(calls, 1);
});
