import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import { AgentRunnerService, accountFingerprint, type AgentRunnerAdapter, type RunOutcome, type StopReason } from '../src/services/agentRunner';
import { TaskRunService } from '../src/services/taskRunner';
import { TaskQueueService, restartForTests, setQueueMover } from '../src/services/taskQueue';
import { TaskService } from '../src/services/taskService';
import { writeTaskRun } from '../src/services/taskRunRecord';
import { writeOwner } from '../src/services/taskOwner';
import { stringifyMarkdown, parseMarkdown } from '../src/utils/markdown';

const posix = { skip: process.platform === 'win32' };
const A = 'TASK-2026-0001';
const B = 'TASK-2026-0002';
const C = 'TASK-2026-0003';

/**
 * Every fake run started in the current test. The runner's slot and the run going are process-wide, so a test that
 * fails while a run is still going must not leave it for the next test (which would then see a busy runner and fail
 * in turn): each test's clean-up ends them and waits until the runner is idle.
 */
const liveRuns: { alive: boolean; done: (o: RunOutcome) => void }[] = [];

/** A throwaway fictional workspace with three tasks ready to run in the background. */
async function workspace(t: { after: (fn: () => Promise<void> | void) => void }): Promise<string> {
  const dir = await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), 'gtd-taskqueue-')));
  const previous = process.env.ESB_WORKSPACE_PATH;
  process.env.ESB_WORKSPACE_PATH = dir;
  t.after(async () => {
    // No line moves on while the test's runs are ended here.
    setQueueMover(null);
    const settled = await eventually(() => {
      for (const run of liveRuns) {
        if (!run.alive) continue;
        run.alive = false;
        run.done({ exit_code: null, result: null, stderr: '', stopped: 'cancelled', cleanup: 'verified' });
      }
      return liveRuns.every((r) => !r.alive) && !AgentRunnerService.busy() && TaskRunService.going() === null;
    });
    liveRuns.length = 0;
    restartForTests();
    if (previous === undefined) delete process.env.ESB_WORKSPACE_PATH;
    else process.env.ESB_WORKSPACE_PATH = previous;
    // A line's display file can still be landing from a write that began before the clean-up: retry the removal.
    await fsp.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    // Said here, at the test that left it, rather than as failures in the tests after it.
    assert.ok(settled, 'the test left a run going that could not be ended');
  });
  restartForTests();
  await fsp.mkdir(path.join(dir, '.claude', 'commands'), { recursive: true });
  await fsp.writeFile(path.join(dir, '.claude', 'commands', 'gtd-task.md'), 'Fictional command.\n');
  await fsp.mkdir(path.join(dir, 'outputs', 'templates', 'brief'), { recursive: true });
  await fsp.writeFile(path.join(dir, 'outputs', 'templates', 'brief', 'output.md'), stringifyMarkdown('Fictional template.', { id: 'brief', name: 'brief', format: 'md' }));
  for (const id of [A, B, C]) await writeTask(dir, id, { status: 'backlog' });
  return dir;
}

async function writeTask(ws: string, id: string, data: Record<string, unknown>): Promise<void> {
  const dir = path.join(ws, 'tasks', 'active', id);
  await fsp.mkdir(dir, { recursive: true });
  await fsp.writeFile(path.join(dir, 'task.md'), stringifyMarkdown('Write a short fictional plan.', {
    schema_version: '1.0', type: 'task', id, title: `Fictional plan ${id}`, priority: 'medium',
    created_at: '2026-06-01T00:00:00.000Z', updated_at: '2026-06-01T00:00:00.000Z',
    deliverables: [{ id: 'DEL-01', template_ref: 'brief', format: 'md', status: 'pending' }], ...data,
  }));
}

/** An adapter that runs nothing: the test plays each run and decides when and how it ends. */
function fakeAdapter(options: { beforeStatus?: () => Promise<void> } = {}) {
  const runs: { prompt: string; done: (o: RunOutcome) => void; alive: boolean }[] = [];
  const stops: StopReason[] = [];
  const status = { id: 'fake', label: 'Fake tool', installed: true, logged_in: true, problems: [] as { code: 'not_logged_in'; message: string }[], account: { email: 'someone@example.com', organization: null, plan: 'pro' }, config_folder: null };
  const adapter: AgentRunnerAdapter = {
    id: 'fake', label: 'Fake tool',
    status: async () => { await options.beforeStatus?.(); return { ...status }; },
    start: (_ws, prompt, done) => {
      const run = { prompt, done, alive: true };
      runs.push(run);
      liveRuns.push(run);
      return {
        pid: null,
        alive: () => run.alive,
        stop: async (reason) => {
          stops.push(reason);
          run.alive = false;
          done({ exit_code: null, result: null, stderr: '', stopped: reason, cleanup: 'verified' });
        },
      };
    },
  };
  return { adapter, runs, stops, fingerprint: accountFingerprint(status) };
}

/** What the page sends: the version it read and the account it showed. */
async function seen(id: string, fingerprint: string) {
  const task = await new TaskService().getTask(id) as unknown as { updated_at: string; file_revision: string };
  return { task_id: id, seen: task.updated_at, seen_revision: task.file_revision, account: fingerprint };
}

/**
 * Waits for a condition, returning as soon as it holds: the limit only bounds a real failure, so it is generous (a
 * full run of every suite on a busy machine can take several seconds for one start to go through its checks).
 */
async function eventually(check: () => Promise<boolean> | boolean, ms = 20_000): Promise<boolean> {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 20))) if (await check()) return true;
  return check();
}
const idle = () => eventually(() => !AgentRunnerService.busy() && TaskRunService.going() === null);

/** Ends the run going: as a run that failed on its own (the line moves on however a run ends). */
function endRun(fake: ReturnType<typeof fakeAdapter>, index: number, outcome: Partial<RunOutcome> = {}): void {
  const run = fake.runs[index]!;
  run.alive = false;
  run.done({ exit_code: 1, result: { subtype: 'error_during_execution', is_error: true, num_turns: 3, permission_denials: [] }, stderr: '', cleanup: 'verified', ...outcome });
}

/** A run started directly (as the Start button does) for task A, holding the slot. */
async function startA(fake: ReturnType<typeof fakeAdapter>, runs: TaskRunService) {
  const s = await seen(A, fake.fingerprint);
  return runs.start(A, { seen: s.seen, seenRevision: s.seen_revision, account: s.account });
}

test('tasks added while a run goes wait in order; each starts when the previous run ends, however it ended', posix, async (t) => {
  await workspace(t);
  const fake = fakeAdapter();
  const runs = new TaskRunService(fake.adapter);
  const queue = new TaskQueueService(runs);
  setQueueMover(queue);
  await startA(fake, runs);
  await queue.add(await seen(B, fake.fingerprint));
  const view = await queue.add(await seen(C, fake.fingerprint));
  assert.deepEqual(view.items.map((i) => [i.task_id, i.state, i.position]), [[B, 'waiting', 1], [C, 'waiting', 2]]);
  assert.equal(fake.runs.length, 1, 'nothing starts beside the run going');

  endRun(fake, 0);
  assert.ok(await eventually(() => fake.runs.length === 2), 'the next one starts');
  assert.equal(fake.runs[1]!.prompt, `/gtd-task ${B}`);
  // Out of the line once its start returned (the launch itself happens a moment before).
  assert.ok(await eventually(async () => (await queue.get()).items.length === 1));
  assert.deepEqual((await queue.get()).items.map((i) => [i.task_id, i.position]), [[C, 1]]);

  // Stopped from its page: the line still moves on.
  await runs.cancel(B, (await runs.get(B))!.run_id);
  assert.ok(await eventually(() => fake.runs.length === 3), 'after a Stop the next one starts too');
  assert.equal(fake.runs[2]!.prompt, `/gtd-task ${C}`);
  endRun(fake, 2);
  assert.ok(await idle());
  assert.equal((await queue.get()).items.length, 0, 'an empty line');
});

test('a task that changed since it was added is not started; the line goes on', posix, async (t) => {
  const ws = await workspace(t);
  const fake = fakeAdapter();
  const runs = new TaskRunService(fake.adapter);
  const queue = new TaskQueueService(runs);
  setQueueMover(queue);
  await startA(fake, runs);
  await queue.add(await seen(B, fake.fingerprint));
  await queue.add(await seen(C, fake.fingerprint));
  // B changes after it was added (another version): never started without the user.
  const file = path.join(ws, 'tasks', 'active', B, 'task.md');
  const raw = parseMarkdown(await fsp.readFile(file, 'utf-8'));
  await writeTask(ws, B, { ...(raw.data as Record<string, unknown>), title: 'Changed title', updated_at: '2026-06-02T00:00:00.000Z' });
  endRun(fake, 0);
  assert.ok(await eventually(() => fake.runs.length === 2));
  assert.equal(fake.runs[1]!.prompt, `/gtd-task ${C}`, 'C started, B skipped');
  // C leaves the line once its start returned, a moment after the launch itself: wait for that, then check exactly.
  assert.ok(await eventually(async () => (await queue.get()).items.length === 1));
  const view = await queue.get();
  assert.deepEqual(view.items.map((i) => [i.task_id, i.state, i.reason, i.position]), [[B, 'not_started', 'changed', null]]);
  endRun(fake, 1);
  assert.ok(await idle());
});

test('a task someone else is working on is not started from the line', posix, async (t) => {
  const ws = await workspace(t);
  const fake = fakeAdapter();
  const runs = new TaskRunService(fake.adapter);
  const queue = new TaskQueueService(runs);
  setQueueMover(queue);
  await startA(fake, runs);
  await queue.add(await seen(B, fake.fingerprint));
  await writeOwner(ws, B, 'claude-code', 'terminal', new Date());
  endRun(fake, 0);
  assert.ok(await eventually(async () => (await queue.get()).items[0]?.state === 'not_started'));
  assert.equal(fake.runs.length, 1, 'never started over someone else\'s work');
  assert.equal((await queue.get()).items[0]!.reason, 'owned');
});

test('after a restart the line is not resumed: those tasks show as not started', posix, async (t) => {
  await workspace(t);
  const fake = fakeAdapter();
  const runs = new TaskRunService(fake.adapter);
  const queue = new TaskQueueService(runs);
  setQueueMover(queue);
  await startA(fake, runs);
  await queue.add(await seen(B, fake.fingerprint));
  assert.ok(await eventually(async () => {
    const f = await fsp.readFile(path.join(process.env.ESB_WORKSPACE_PATH!, '.situation-board', 'task-queue.json'), 'utf-8').catch(() => '');
    return f.includes(B);
  }), 'the line is shown in its file');
  restartForTests();
  const view = await queue.get();
  assert.equal(view.where, 'closed');
  assert.deepEqual(view.items.map((i) => [i.task_id, i.state, i.reason]), [[B, 'not_started', 'restarted']]);
  endRun(fake, 0);
  assert.ok(await idle());
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(fake.runs.length, 1, 'nothing started from a line after a restart');
});

test('Remove and Pause: a removed task never starts; a paused line starts nothing until it is started again', posix, async (t) => {
  await workspace(t);
  const fake = fakeAdapter();
  const runs = new TaskRunService(fake.adapter);
  const queue = new TaskQueueService(runs);
  setQueueMover(queue);
  await startA(fake, runs);
  const added = await queue.add(await seen(B, fake.fingerprint));
  await queue.add(await seen(C, fake.fingerprint));
  await queue.remove(added.items[0]!.queue_id);
  await queue.pause();
  endRun(fake, 0);
  assert.ok(await idle());
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(fake.runs.length, 1, 'paused: nothing started');
  await queue.resume((await queue.get()).generation);
  assert.ok(await eventually(() => fake.runs.length === 2));
  assert.equal(fake.runs[1]!.prompt, `/gtd-task ${C}`, 'the removed task never started');
  endRun(fake, 1);
  assert.ok(await idle());
});

test('a run that ended for the account or the plan pauses the line; nothing is skipped', posix, async (t) => {
  await workspace(t);
  const fake = fakeAdapter();
  const runs = new TaskRunService(fake.adapter);
  const queue = new TaskQueueService(runs);
  setQueueMover(queue);
  await startA(fake, runs);
  await queue.add(await seen(B, fake.fingerprint));
  await queue.add(await seen(C, fake.fingerprint));
  endRun(fake, 0);
  assert.ok(await eventually(() => fake.runs.length === 2));
  // B (started from the line) ends on the plan's limit: C would end the same way.
  endRun(fake, 1, { result: { subtype: 'success', is_error: true, result: "You've hit your usage limit · resets 3pm", num_turns: 1, permission_denials: [] }, exit_code: 1 });
  assert.ok(await idle());
  assert.ok(await eventually(async () => (await queue.get()).paused));
  const view = await queue.get();
  assert.equal(view.paused_reason, 'plan_limit');
  assert.deepEqual(view.items.map((i) => [i.task_id, i.state]), [[C, 'waiting']]);
  assert.equal(fake.runs.length, 2);
});

test('a pause while a start from the line is being checked: it is not launched and waits', posix, async (t) => {
  await workspace(t);
  let queue: TaskQueueService | null = null;
  let pauseNext = false;
  const fake = fakeAdapter({ beforeStatus: async () => { if (pauseNext) { pauseNext = false; await queue!.pause(); } } });
  const runs = new TaskRunService(fake.adapter);
  queue = new TaskQueueService(runs);
  setQueueMover(queue);
  await startA(fake, runs);
  await queue.add(await seen(B, fake.fingerprint));
  pauseNext = true;
  endRun(fake, 0);
  // Wait for the end state itself (paused, nothing starting, no run going): its checks can take a while on a busy
  // machine, so a fixed pause after an earlier condition could look before the pause happened.
  assert.ok(await eventually(async () => {
    const v = await queue!.get();
    return v.paused && !v.items.some((i) => i.state === 'starting') && TaskRunService.going() === null;
  }));
  assert.equal(fake.runs.length, 1, 'paused during its checks: never launched');
  const view = await queue.get();
  assert.ok(view.paused);
  assert.deepEqual(view.items.map((i) => [i.task_id, i.state]), [[B, 'waiting']]);
});

test('one way in, and the shown file carries no version or account', posix, async (t) => {
  const ws = await workspace(t);
  const fake = fakeAdapter();
  const runs = new TaskRunService(fake.adapter);
  const queue = new TaskQueueService(runs);
  setQueueMover(queue);
  await startA(fake, runs);
  const added = await seen(B, fake.fingerprint);
  await queue.add(added);
  assert.equal(await TaskQueueService.queued(ws, B), true, 'a direct Start of B is refused while it waits');
  await assert.rejects(queue.add(added), (err: Error & { details?: { code?: string } }) => err.details?.code === 'already_queued');
  // A task that cannot run in the background never waits in line.
  await writeTask(ws, C, { status: 'in_progress' });
  await assert.rejects(queue.add(await seen(C, fake.fingerprint)), (err: Error & { details?: { code?: string } }) => err.details?.code === 'status');
  assert.ok(await eventually(async () => (await fsp.readFile(path.join(ws, '.situation-board', 'task-queue.json'), 'utf-8').catch(() => '')).includes(B)));
  const file = await fsp.readFile(path.join(ws, '.situation-board', 'task-queue.json'), 'utf-8');
  assert.ok(!file.includes(added.seen_revision) && !file.includes(added.account), 'no version or account on disk');
  endRun(fake, 0);
  assert.ok(await eventually(() => fake.runs.length === 2));
  endRun(fake, 1);
  assert.ok(await idle());
});

test('an old Start the line again never undoes a newer pause', posix, async (t) => {
  await workspace(t);
  const fake = fakeAdapter();
  const runs = new TaskRunService(fake.adapter);
  const queue = new TaskQueueService(runs);
  setQueueMover(queue);
  await startA(fake, runs);
  await queue.add(await seen(B, fake.fingerprint));
  const pausedOnce = await queue.pause();
  await queue.resume(pausedOnce.generation);
  await queue.pause();
  // The request a page sent from the first pause arrives late.
  await assert.rejects(queue.resume(pausedOnce.generation), (err: Error & { details?: { code?: string } }) => err.details?.code === 'stale');
  endRun(fake, 0);
  assert.ok(await idle());
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(fake.runs.length, 1, 'still paused: nothing started');
});

test('a run started directly that ended for the plan pauses a waiting line too', posix, async (t) => {
  await workspace(t);
  const fake = fakeAdapter();
  const runs = new TaskRunService(fake.adapter);
  const queue = new TaskQueueService(runs);
  setQueueMover(queue);
  await startA(fake, runs);
  await queue.add(await seen(B, fake.fingerprint));
  endRun(fake, 0, { result: { subtype: 'success', is_error: true, result: "You've hit your usage limit · resets 3pm", num_turns: 1, permission_denials: [] }, exit_code: 1 });
  assert.ok(await idle());
  assert.ok(await eventually(async () => (await queue.get()).paused));
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(fake.runs.length, 1, 'B did not start after a plan limit');
  assert.equal((await queue.get()).paused_reason, 'plan_limit');
});

test('an unreadable run lease pauses the line instead of retrying in a loop', posix, async (t) => {
  const ws = await workspace(t);
  const fake = fakeAdapter();
  let starts = 0;
  const runs = new TaskRunService(fake.adapter);
  const start = runs.start.bind(runs);
  runs.start = (...args) => { starts += 1; return start(...args); };
  const queue = new TaskQueueService(runs);
  setQueueMover(queue);
  await fsp.mkdir(path.join(ws, '.situation-board'), { recursive: true });
  await fsp.writeFile(path.join(ws, '.situation-board', 'run-slot.json'), '{');
  await queue.add(await seen(B, fake.fingerprint));
  assert.ok(await eventually(async () => (await queue.get()).paused));
  await new Promise((r) => setTimeout(r, 500));
  assert.equal((await queue.get()).paused_reason, 'lease_unreadable');
  assert.ok(starts <= 2, `tried ${starts} times`);
  assert.equal(fake.runs.length, 0);
});

test('a task run from elsewhere after it was added is not run again from the line', posix, async (t) => {
  const ws = await workspace(t);
  const fake = fakeAdapter();
  const runs = new TaskRunService(fake.adapter);
  const queue = new TaskQueueService(runs);
  setQueueMover(queue);
  await startA(fake, runs);
  await queue.add(await seen(B, fake.fingerprint));
  // Another dashboard (or a stale page) ran B meanwhile and it ended without touching the task.
  await new Promise((r) => setTimeout(r, 5));
  const at = new Date().toISOString();
  await writeTaskRun(ws, { task_id: B, run_id: 'f'.repeat(32), status: 'failed', reason: 'did_not_finish', started_at: at, ended_at: at, heartbeat_at: at, pid: null });
  endRun(fake, 0);
  assert.ok(await eventually(async () => (await queue.get()).items[0]?.state === 'not_started'));
  assert.equal((await queue.get()).items[0]!.reason, 'ran_meanwhile');
  assert.equal(fake.runs.length, 1, 'B was not run a second time');
});

test('a line another open dashboard keeps: no second line here, and a direct Start of its task is refused', posix, async (t) => {
  const ws = await workspace(t);
  const fake = fakeAdapter();
  const queue = new TaskQueueService(new TaskRunService(fake.adapter));
  setQueueMover(queue);
  // The file of another dashboard whose process is open (this test's parent process stands in for it).
  await fsp.mkdir(path.join(ws, '.situation-board'), { recursive: true });
  await fsp.writeFile(path.join(ws, '.situation-board', 'task-queue.json'), JSON.stringify({
    session: 'a'.repeat(32), pid: process.ppid, heartbeat_at: '2026-01-01T00:00:00.000Z', paused: false,
    items: [{ queue_id: 'b'.repeat(32), task_id: B, state: 'waiting', queued_at: '2026-01-01T00:00:00.000Z' }],
  }));
  assert.equal((await queue.get()).where, 'elsewhere', 'a quiet heartbeat does not make an open dashboard closed');
  assert.equal(await TaskQueueService.queued(ws, B), true);
  await assert.rejects(queue.add(await seen(C, fake.fingerprint)), (err: Error & { details?: { code?: string } }) => err.details?.code === 'line_elsewhere');
});

test('a run that started before the task was added but ended after it counts as run meanwhile', posix, async (t) => {
  const ws = await workspace(t);
  const fake = fakeAdapter();
  const runs = new TaskRunService(fake.adapter);
  const queue = new TaskQueueService(runs);
  setQueueMover(queue);
  await startA(fake, runs);
  const before = new Date().toISOString();
  await new Promise((r) => setTimeout(r, 5));
  await queue.add(await seen(B, fake.fingerprint));
  // Another dashboard's direct run of B: begun before B was added, ended after.
  await new Promise((r) => setTimeout(r, 5));
  const after = new Date().toISOString();
  await writeTaskRun(ws, { task_id: B, run_id: 'e'.repeat(32), status: 'failed', reason: 'did_not_finish', started_at: before, ended_at: after, heartbeat_at: after, pid: null });
  endRun(fake, 0);
  assert.ok(await eventually(async () => (await queue.get()).items[0]?.state === 'not_started'));
  assert.equal((await queue.get()).items[0]!.reason, 'ran_meanwhile');
  assert.equal(fake.runs.length, 1);
});

test('a run in another dashboard that ended for the plan pauses this line before its next start', posix, async (t) => {
  const ws = await workspace(t);
  const fake = fakeAdapter();
  const runs = new TaskRunService(fake.adapter);
  const queue = new TaskQueueService(runs);
  setQueueMover(queue);
  await startA(fake, runs);
  await queue.add(await seen(B, fake.fingerprint));
  await new Promise((r) => setTimeout(r, 5));
  const at = new Date().toISOString();
  // Task C, run elsewhere, ended on the plan's limit after B was added.
  await writeTaskRun(ws, { task_id: C, run_id: 'd'.repeat(32), status: 'failed', reason: 'plan_limit', started_at: at, ended_at: at, heartbeat_at: at, pid: null });
  endRun(fake, 0);
  assert.ok(await eventually(async () => (await queue.get()).paused));
  assert.equal((await queue.get()).paused_reason, 'plan_limit');
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(fake.runs.length, 1, 'B did not start');
});

test('a run elsewhere that ends just before the start (after the early check) is still seen, under the lease', posix, async (t) => {
  const ws = await workspace(t);
  const fake = fakeAdapter();
  const runs = new TaskRunService(fake.adapter);
  const queue = new TaskQueueService(runs);
  setQueueMover(queue);
  await startA(fake, runs);
  await queue.add(await seen(B, fake.fingerprint));
  await queue.add(await seen(C, fake.fingerprint));
  // The first start from the line: another dashboard's run of B ends right before it (after the line's early check),
  // and a run of A elsewhere ends on the plan's limit right before C's start.
  const original = runs.start.bind(runs);
  let calls = 0;
  runs.start = async (id, input) => {
    calls += 1;
    const at = new Date().toISOString();
    if (id === B) await writeTaskRun(ws, { task_id: B, run_id: 'c'.repeat(32), status: 'failed', reason: 'did_not_finish', started_at: at, ended_at: at, heartbeat_at: at, pid: null });
    if (id === C) await writeTaskRun(ws, { task_id: A, run_id: 'b'.repeat(32), status: 'failed', reason: 'plan_limit', started_at: at, ended_at: at, heartbeat_at: at, pid: null });
    return original(id, input);
  };
  endRun(fake, 0);
  assert.ok(await eventually(async () => (await queue.get()).paused));
  const view = await queue.get();
  assert.equal(fake.runs.length, 1, 'neither B nor C launched');
  assert.equal(view.paused_reason, 'plan_limit');
  assert.deepEqual(view.items.map((i) => [i.task_id, i.state, i.reason ?? null]), [[B, 'not_started', 'ran_meanwhile'], [C, 'waiting', null]]);
  assert.equal(calls, 2);
});

test('an update after Request changes waits in line as an update and starts as one; a mismatched kind is refused', posix, async (t) => {
  const ws = await workspace(t);
  // Task B after Request changes: one finished file, one open request, an earlier run log.
  const dir = path.join(ws, 'tasks', 'active', B);
  await fsp.mkdir(path.join(dir, 'deliverables'), { recursive: true });
  await fsp.mkdir(path.join(dir, 'executions'), { recursive: true });
  await fsp.writeFile(path.join(dir, 'deliverables', 'DEL-01.md'), '# Fictional plan\n\nA first version.\n');
  await fsp.writeFile(path.join(dir, 'executions', '2026-06-01T10-00-00Z.md'), 'Fictional first log.\n');
  await writeTask(ws, B, {
    status: 'in_progress',
    deliverables: [{ id: 'DEL-01', template_ref: 'brief', format: 'md', status: 'complete', file_path: `tasks/active/${B}/deliverables/DEL-01.md` }],
    change_requests: [{ id: 'CR-01', request_id: 'r-1', requested_at: '2026-06-02T08:00:00.000Z', feedback: 'Make it shorter.', status: 'open' }],
  });
  const fake = fakeAdapter();
  const runs = new TaskRunService(fake.adapter);
  const queue = new TaskQueueService(runs);
  setQueueMover(queue);
  await startA(fake, runs);

  // The page offered a first run, but the task is an update now (and the other way round for A's sibling C).
  await assert.rejects(queue.add(await seen(B, fake.fingerprint)), (e: { details?: { code?: string } }) => e.details?.code === 'kind_changed');
  await assert.rejects(queue.add({ ...(await seen(C, fake.fingerprint)), kind: 'rework' }), (e: { details?: { code?: string } }) => e.details?.code === 'kind_changed');
  await assert.rejects(queue.add({ ...(await seen(B, fake.fingerprint)), kind: 'other' }), (e: { statusCode?: number }) => e.statusCode === 400);

  await queue.add({ ...(await seen(B, fake.fingerprint)), kind: 'rework' });
  endRun(fake, 0);
  assert.ok(await eventually(() => fake.runs.length === 2), 'the update starts from the line');
  assert.equal(fake.runs[1]!.prompt, `/gtd-task ${B}`);
  assert.equal((await runs.get(B))?.kind, 'rework', 'started as an update, not a first run');
  endRun(fake, 1);
  assert.ok(await idle());
});
