import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import { AgentRunnerService, accountFingerprint, type AgentRunnerAdapter, type RunOutcome } from '../src/services/agentRunner';
import { TaskRunService, folderNames } from '../src/services/taskRunner';
import { TaskService } from '../src/services/taskService';
import { readOwner } from '../src/services/taskOwner';
import { readTaskRun } from '../src/services/taskRunRecord';
import { stringifyMarkdown, parseMarkdown } from '../src/utils/markdown';

/**
 * Rework runs (#585): an update of a task's one file after Request changes, in the background. Fictional workspaces and
 * a fake adapter only: nothing is ever launched.
 */

const ID = 'TASK-2026-0001';
const posix = { skip: process.platform === 'win32' };
const FILE = `tasks/active/${ID}/deliverables/DEL-01_260601.md`;
const OLD_LOG = '2026-06-01T10-00-00Z.md';
const EARLIER = { id: 'CR-1', request_id: 'req-00000001', requested_at: '2026-06-01T11:00:00.000Z', feedback: 'Add a date.', status: 'addressed', addressed_at: '2026-06-01T12:00:00.000Z' };
const { addressed_at: _unused, ...EARLIER_OPEN } = { ...EARLIER, status: 'open' };
void _unused;
const OPEN = { id: 'CR-2', request_id: 'req-00000002', requested_at: '2026-06-02T09:00:00.000Z', feedback: 'Make the plan shorter.', status: 'open' };
const ROW = { id: 'DEL-01', template_ref: 'brief', format: 'md', status: 'complete', file_path: FILE };

async function writeTask(ws: string, data: Record<string, unknown>, body = 'Write a short fictional plan.'): Promise<void> {
  const dir = path.join(ws, 'tasks', 'active', ID);
  await fsp.mkdir(dir, { recursive: true });
  await fsp.writeFile(path.join(dir, 'task.md'), stringifyMarkdown(body, {
    schema_version: '1.0', type: 'task', id: ID, title: 'Fictional plan', priority: 'medium',
    created_at: '2026-06-01T00:00:00.000Z', updated_at: '2026-06-02T09:00:00.000Z', ...data,
  }));
}

/** A fictional task after Request changes: one finished file, one earlier addressed request and one open one. */
async function workspace(t: { after: (fn: () => Promise<void> | void) => void }, overrides: Record<string, unknown> = {}): Promise<string> {
  const ws = await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), 'gtd-rework-')));
  const previous = process.env.ESB_WORKSPACE_PATH;
  process.env.ESB_WORKSPACE_PATH = ws;
  t.after(async () => {
    if (previous === undefined) delete process.env.ESB_WORKSPACE_PATH;
    else process.env.ESB_WORKSPACE_PATH = previous;
    await fsp.rm(ws, { recursive: true, force: true });
  });
  await fsp.mkdir(path.join(ws, '.claude', 'commands'), { recursive: true });
  await fsp.writeFile(path.join(ws, '.claude', 'commands', 'gtd-task.md'), 'Fictional command.\n');
  for (const [slug, format] of [['brief', 'md'], ['deck', 'pdf']]) {
    await fsp.mkdir(path.join(ws, 'outputs', 'templates', slug!), { recursive: true });
    await fsp.writeFile(path.join(ws, 'outputs', 'templates', slug!, 'output.md'), stringifyMarkdown('Fictional template.', { id: slug, name: slug, format }));
  }
  const dir = path.join(ws, 'tasks', 'active', ID);
  await fsp.mkdir(path.join(dir, 'deliverables'), { recursive: true });
  await fsp.mkdir(path.join(dir, 'executions'), { recursive: true });
  await fsp.writeFile(path.join(ws, FILE), '# Fictional plan\n\nA long first version.\n');
  await fsp.writeFile(path.join(dir, 'executions', OLD_LOG), 'Fictional first log.\n');
  await writeTask(ws, { status: 'in_progress', deliverables: [ROW], change_requests: [EARLIER, OPEN], ...overrides });
  return ws;
}

function fakeAdapter() {
  const runs: { done: (o: RunOutcome) => void }[] = [];
  const status = { id: 'fake', label: 'Fake tool', installed: true, logged_in: true, problems: [] as { code: 'not_logged_in'; message: string }[], account: { email: 'someone@example.com', organization: null, plan: 'pro' }, config_folder: null };
  const adapter: AgentRunnerAdapter = {
    id: 'fake', label: 'Fake tool',
    status: async () => ({ ...status }),
    start: (_ws, _prompt, done) => {
      const run = { done, alive: true };
      runs.push(run);
      return { pid: null, alive: () => run.alive, stop: async (reason) => { run.alive = false; done({ exit_code: null, result: null, stderr: '', stopped: reason, cleanup: 'verified' }); } };
    },
  };
  return { adapter, runs, fingerprint: accountFingerprint(status) };
}

async function seen(fake: ReturnType<typeof fakeAdapter>, ...kind: unknown[]) {
  const task = await new TaskService().getTask(ID) as unknown as { updated_at: string; file_revision: string };
  // No kind given: a rework; an explicit `undefined`: a page that says nothing (an older one).
  return { seen: task.updated_at, seenRevision: task.file_revision, account: fake.fingerprint, kind: kind.length ? kind[0] : 'rework' };
}

const success: RunOutcome = { exit_code: 0, result: { subtype: 'success', num_turns: 12, permission_denials: [] }, stderr: '', cleanup: 'verified' };

async function eventually(check: () => Promise<boolean> | boolean, ms = 4000): Promise<boolean> {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 20))) if (await check()) return true;
  return check();
}
const idle = () => eventually(() => !AgentRunnerService.busy() && TaskRunService.going() === null);

const logName = () => `${new Date().toISOString().replace(/:/g, '-').replace(/\.\d{3}Z$/, 'Z')}.md`;

/** Plays an assistant that did the update (each part can be left out or done wrong). */
async function rework(ws: string, o: { content?: string; address?: boolean; log?: boolean | string; status?: string; requests?: unknown[]; row?: Record<string, unknown>; extra?: boolean; oldLog?: string; body?: string; data?: Record<string, unknown>; secondLog?: boolean; strayLogFile?: boolean } = {}): Promise<void> {
  const dir = path.join(ws, 'tasks', 'active', ID);
  if (o.content !== undefined) await fsp.writeFile(path.join(ws, FILE), o.content);
  else await fsp.writeFile(path.join(ws, FILE), '# Fictional plan\n\nShort.\n');
  if (o.extra) await fsp.writeFile(path.join(dir, 'deliverables', 'notes.md'), 'extra');
  if (o.oldLog !== undefined) await fsp.writeFile(path.join(dir, 'executions', OLD_LOG), o.oldLog);
  if (o.log !== false) await fsp.writeFile(path.join(dir, 'executions', logName()), typeof o.log === 'string' ? o.log : 'Fictional update log.\n');
  if (o.secondLog) await fsp.writeFile(path.join(dir, 'executions', logName().replace(/\.md$/, '-second.md')), 'A second fictional log.\n');
  if (o.strayLogFile) await fsp.writeFile(path.join(dir, 'executions', 'notes.txt'), 'not a log');
  const raw = parseMarkdown(await fsp.readFile(path.join(dir, 'task.md'), 'utf-8'));
  const data = raw.data as Record<string, unknown>;
  const requests = o.requests ?? [EARLIER, o.address === false ? OPEN : { ...OPEN, status: 'addressed', addressed_at: new Date().toISOString() }];
  await writeTask(ws, { ...data, status: o.status ?? 'in_review', updated_at: new Date().toISOString(), deliverables: [o.row ?? ROW], change_requests: requests, ...(o.data ?? {}) }, o.body ?? raw.content);
}

/** The kept previous version, removed from outside (whatever removes it). */
async function removeKept(ws: string): Promise<void> {
  const dir = path.join(ws, '.situation-board', 'task-runs', 'previous', ID);
  const [run] = await fsp.readdir(dir);
  await fsp.rm(path.join(dir, run!, 'DEL-01_260601.md'));
}

async function editTask(ws: string, change: (data: Record<string, unknown>) => Record<string, unknown>): Promise<void> {
  const file = path.join(ws, 'tasks', 'active', ID, 'task.md');
  const raw = parseMarkdown(await fsp.readFile(file, 'utf-8'));
  await fsp.writeFile(file, stringifyMarkdown(raw.content, change(raw.data as Record<string, unknown>)));
}
const renameTask = (ws: string) => editTask(ws, (d) => ({ ...d, id: 'TASK-2026-0002' }));
const keepUpdatedAt = (ws: string) => editTask(ws, (d) => ({ ...d, updated_at: '2026-06-02T09:00:00.000Z' }));

async function runWith(t: Parameters<typeof workspace>[0], play: (ws: string) => Promise<void>, overrides: Record<string, unknown> = {}) {
  const ws = await workspace(t, overrides);
  const fake = fakeAdapter();
  const service = new TaskRunService(fake.adapter);
  const started = await service.start(ID, await seen(fake));
  assert.equal(fake.runs.length, 1, 'launched once');
  await play(ws);
  fake.runs[0]!.done(success);
  assert.ok(await idle(), 'the run ended');
  const run = await readTaskRun(ws, ID);
  return { ws, started, run };
}

test('a rework run keeps the previous version first, and succeeds when the file changed and the request is addressed', posix, async (t) => {
  const { ws, started, run } = await runWith(t, (ws) => rework(ws));
  assert.equal(run?.status, 'succeeded', JSON.stringify(run));
  assert.equal(run?.kind, 'rework');
  const kept = path.join(ws, '.situation-board', 'task-runs', 'previous', ID, started.run_id);
  assert.equal(await fsp.readFile(path.join(kept, 'DEL-01_260601.md'), 'utf-8'), '# Fictional plan\n\nA long first version.\n', 'the previous file is kept as it was');
  assert.match(await fsp.readFile(path.join(kept, 'task.md'), 'utf-8'), /Make the plan shorter/, 'the task file as it was is kept');
  assert.deepEqual(await readOwner(ws, ID), { state: 'free' }, 'released after the run');
  assert.equal(JSON.stringify(run).includes('Make the plan shorter'), false, 'no feedback text in the record');
});

test('a stopped rework says whether its kept copy is intact', posix, async (t) => {
  for (const lose of [false, true]) {
    const ws = await workspace(t);
    const fake = fakeAdapter();
    const service = new TaskRunService(fake.adapter);
    const started = await service.start(ID, await seen(fake));
    if (lose) await removeKept(ws);
    await service.cancel(ID, started.run_id);
    assert.ok(await idle());
    const run = await readTaskRun(ws, ID);
    assert.equal(run?.status, 'cancelled');
    assert.equal(run?.kept, !lose, `copy ${lose ? 'removed' : 'kept'}`);
  }
});

test('the run page offers a rework only as one, and a start for another kind is refused before anything is claimed', posix, async (t) => {
  const ws = await workspace(t);
  const fake = fakeAdapter();
  const service = new TaskRunService(fake.adapter);
  assert.equal((await service.eligibility(ws, ID)).kind, 'rework');
  for (const kind of [undefined, 'first']) {
    await assert.rejects(service.start(ID, await seen(fake, kind)), (err: Error & { details?: { code?: string } }) => err.details?.code === 'kind_changed', String(kind));
    assert.equal(fake.runs.length, 0);
    assert.deepEqual(await readOwner(ws, ID), { state: 'free' });
    assert.ok(await idle());
  }
  await assert.rejects(service.start(ID, await seen(fake, 'later')), /Unknown kind/);
  assert.equal(await fsp.stat(path.join(ws, '.situation-board', 'task-runs', 'previous')).catch(() => null), null, 'no copy kept for a start that did not happen');
});

test('a task outside the narrow rework shape is refused with its reason', posix, async (t) => {
  const cases: Array<[string, Record<string, unknown>, string, ((ws: string) => Promise<void>)?]> = [
    ['two open requests', { change_requests: [EARLIER_OPEN, OPEN] }, 'rework_shape'],
    ['request without feedback', { change_requests: [EARLIER, { ...OPEN, feedback: '  ' }] }, 'rework_requests'],
    ['request id twice', { change_requests: [EARLIER, { ...OPEN, id: 'CR-1' }] }, 'rework_requests'],
    ['retry key twice', { change_requests: [EARLIER, { ...OPEN, request_id: EARLIER.request_id }] }, 'rework_requests'],
    ['two deliverables', { deliverables: [ROW, { ...ROW, id: 'DEL-02', file_path: `tasks/active/${ID}/deliverables/DEL-02.md` }] }, 'rework_shape'],
    ['row not complete', { deliverables: [{ ...ROW, status: 'pending' }] }, 'rework_shape'],
    ['pdf', { deliverables: [{ ...ROW, template_ref: 'deck', format: 'pdf' }] }, 'format'],
    ['file elsewhere', { deliverables: [{ ...ROW, file_path: `tasks/active/${ID}/notes/DEL-01.md` }] }, 'rework_file'],
    ['other file in deliverables', {}, 'rework_file', (ws) => fsp.writeFile(path.join(ws, 'tasks', 'active', ID, 'deliverables', 'copy.md'), 'x')],
    ['file missing', {}, 'rework_file', (ws) => fsp.rm(path.join(ws, FILE))],
    ['file empty', {}, 'rework_file', (ws) => fsp.writeFile(path.join(ws, FILE), '')],
    ['file hard-linked', {}, 'rework_file', (ws) => fsp.link(path.join(ws, FILE), path.join(ws, 'elsewhere.md'))],
    ['log is a folder', {}, 'rework_logs', (ws) => fsp.mkdir(path.join(ws, 'tasks', 'active', ID, 'executions', 'sub'))],
  ];
  for (const [label, overrides, code, prepare] of cases) {
    const ws = await workspace(t, overrides);
    await prepare?.(ws);
    const fake = fakeAdapter();
    await assert.rejects(new TaskRunService(fake.adapter).start(ID, await seen(fake)), (err: Error & { details?: { code?: string } }) => err.details?.code === code, label);
    assert.equal(fake.runs.length, 0, `${label}: nothing launched`);
    assert.ok(await idle(), `${label}: slot free`);
  }
});

test('a rework is incomplete unless the file really changed, the request was addressed and nothing else was touched', posix, async (t) => {
  const cases: Array<[string, (ws: string) => Promise<void>, string]> = [
    ['nothing changed', (ws) => rework(ws, { content: '# Fictional plan\n\nA long first version.\n' }), 'nothing_changed'],
    ['only spacing changed', (ws) => rework(ws, { content: '#  Fictional plan\n\n\nA long first   version.\n' }), 'nothing_changed'],
    ['request left open', (ws) => rework(ws, { address: false }), 'requests_open'],
    ['request reworded', (ws) => rework(ws, { requests: [EARLIER, { ...OPEN, feedback: 'Something else.', status: 'addressed', addressed_at: new Date().toISOString() }] }), 'requests_changed'],
    ['earlier request removed', (ws) => rework(ws, { requests: [{ ...OPEN, status: 'addressed', addressed_at: new Date().toISOString() }] }), 'requests_changed'],
    ['request added', (ws) => rework(ws, { requests: [EARLIER, { ...OPEN, status: 'addressed', addressed_at: new Date().toISOString() }, { ...OPEN, id: 'CR-3', request_id: 'req-00000003', status: 'addressed', addressed_at: new Date().toISOString() }] }), 'requests_changed'],
    ['addressed before the run', (ws) => rework(ws, { requests: [EARLIER, { ...OPEN, status: 'addressed', addressed_at: '2026-06-02T10:00:00.000Z' }] }), 'requests_changed'],
    ['not in review', (ws) => rework(ws, { status: 'in_progress' }), 'not_in_review'],
    ['saved under a new name', (ws) => rework(ws, { row: { ...ROW, file_path: `tasks/active/${ID}/deliverables/DEL-01_260602.md` } }), 'path_changed'],
    ['another file added', (ws) => rework(ws, { extra: true }), 'extra_files'],
    ['no new log', (ws) => rework(ws, { log: false }), 'no_new_log'],
    ['blank new log', (ws) => rework(ws, { log: '   \n' }), 'no_new_log'],
    ['earlier log changed', (ws) => rework(ws, { oldLog: 'rewritten' }), 'logs_changed'],
    ['kept copy removed', async (ws) => { await rework(ws); await removeKept(ws); }, 'copy_lost'],
    ['task file names another task', async (ws) => { await rework(ws); await renameTask(ws); }, 'task_changed'],
    ['addressed in the future', (ws) => rework(ws, { requests: [EARLIER, { ...OPEN, status: 'addressed', addressed_at: '2099-01-01T00:00:00.000Z' }] }), 'requests_changed'],
    ['task file not saved again', async (ws) => { await rework(ws); await keepUpdatedAt(ws); }, 'requests_changed'],
  ];
  for (const [label, play, reason] of cases) {
    const { run } = await runWith(t, play);
    assert.equal(run?.status, 'incomplete', label);
    assert.equal(run?.reason, reason, `${label}: ${JSON.stringify(run)}`);
  }
});

test('a rework is incomplete when it changed anything in the task file beyond what an update may change', posix, async (t) => {
  const cases: Array<[string, (ws: string) => Promise<void>, string]> = [
    ['task body rewritten', (ws) => rework(ws, { body: 'A different objective.' }), 'task_edited'],
    ['title changed', (ws) => rework(ws, { data: { title: 'Another title' } }), 'task_edited'],
    ['priority changed', (ws) => rework(ws, { data: { priority: 'high' } }), 'task_edited'],
    ['a field added', (ws) => rework(ws, { data: { due_date: '2026-07-01' } }), 'task_edited'],
  ];
  for (const [label, play, reason] of cases) {
    const { run } = await runWith(t, play);
    assert.equal(run?.status, 'incomplete', label);
    assert.equal(run?.reason, reason, `${label}: ${JSON.stringify(run)}`);
  }
  // An earlier request's other fields count too.
  const noted = await runWith(t, (ws) => rework(ws, { requests: [{ ...EARLIER, note: 'rewritten' }, { ...OPEN, status: 'addressed', addressed_at: new Date().toISOString() }] }), { change_requests: [{ ...EARLIER, note: 'original' }, OPEN] });
  assert.equal(noted.run?.status, 'incomplete', 'an earlier request edited');
  // What an update may change: status, updated_at, the open request, and naming its agent when none was named.
  for (const before of [undefined, null]) {
    const { run } = await runWith(t, (ws) => rework(ws, { data: { preferred_agent: 'executive-report-writer' } }), before === null ? { preferred_agent: null } : {});
    assert.equal(run?.status, 'succeeded', `naming the agent is allowed (was ${before}): ${JSON.stringify(run)}`);
  }
  const fromEmpty = await runWith(t, (ws) => rework(ws, { data: { preferred_agent: 'executive-report-writer' } }), { preferred_agent: '' });
  assert.equal(fromEmpty.run?.status, 'succeeded', `naming the agent where it was empty: ${JSON.stringify(fromEmpty.run)}`);
  const nan = await runWith(t, (ws) => rework(ws, { data: { due_date: Number.NaN } }), { due_date: null });
  assert.equal(nan.run?.reason, 'task_edited', 'a field changed to a number JSON cannot hold is still a change');
  // A title rewritten as an unquoted date is a change (the app would show it as untitled).
  const dated = await runWith(t, async (ws) => {
    await rework(ws);
    const file = path.join(ws, 'tasks', 'active', ID, 'task.md');
    await fsp.writeFile(file, (await fsp.readFile(file, 'utf-8')).replace(/^title: .*$/m, 'title: 2026-05-31T20:00:00-04:00'));
  }, { title: '2026-06-01T00:00:00.000Z' });
  assert.equal(dated.run?.reason, 'task_edited', `title turned into a date: ${JSON.stringify(dated.run)}`);
  // Only the quotes removed (same text): the app now reads a date, so the title is lost: a change.
  const unquotedTitle = await runWith(t, async (ws) => {
    await rework(ws);
    const file = path.join(ws, 'tasks', 'active', ID, 'task.md');
    await fsp.writeFile(file, (await fsp.readFile(file, 'utf-8')).replace(/^title: .*$/m, 'title: 2026-06-01T00:00:00.000Z'));
  }, { title: '2026-06-01T00:00:00.000Z' });
  assert.equal(unquotedTitle.run?.reason, 'task_edited', `title unquoted: ${JSON.stringify(unquotedTitle.run)}`);
  // updated_at saved as an impossible date (it would roll over past the start): not a valid save.
  const badSave = await runWith(t, async (ws) => {
    await rework(ws);
    const file = path.join(ws, 'tasks', 'active', ID, 'task.md');
    await fsp.writeFile(file, (await fsp.readFile(file, 'utf-8')).replace(/^updated_at: .*$/m, 'updated_at: 2026-06-31T12:00:00Z'));
  });
  assert.equal(badSave.run?.status, 'incomplete', `impossible updated_at: ${JSON.stringify(badSave.run)}`);
  // Request timestamps saved again in another spelling of the same moment (unquoted, with milliseconds): no change.
  const earlier = { ...EARLIER, requested_at: '2026-06-01T11:00:00Z', addressed_at: '2026-06-01T12:00:00Z' };
  const respelled = await runWith(t, (ws) => rework(ws, { requests: [{ ...earlier, requested_at: new Date(earlier.requested_at), addressed_at: new Date(earlier.addressed_at) }, { ...OPEN, status: 'addressed', addressed_at: new Date().toISOString() }] }), { change_requests: [earlier, OPEN] });
  assert.equal(respelled.run?.status, 'succeeded', `same moments, other spelling: ${JSON.stringify(respelled.run)}`);
  const mapping = await runWith(t, (ws) => rework(ws, { data: { metadata: { $date: '2026-06-03T00:00:00.000Z' } } }), { metadata: new Date('2026-06-03') });
  assert.equal(mapping.run?.reason, 'task_edited', 'a date replaced by a mapping is a change');
  const spaced = await runWith(t, async (ws) => {
    await rework(ws);
    const file = path.join(ws, 'tasks', 'active', ID, 'task.md');
    await fsp.writeFile(file, (await fsp.readFile(file, 'utf-8')).replace(/^created_at: .*$/m, 'created_at: 2026-06-01 00:00:00Z'));
  });
  assert.equal(spaced.run?.status, 'succeeded', `created_at respelled with a space: ${JSON.stringify(spaced.run)}`);
  // An impossible date is not the date it would roll over to.
  const june31 = await runWith(t, (ws) => rework(ws, { data: { due_date: '2026-06-31' } }), { due_date: '2026-07-01' });
  assert.equal(june31.run?.reason, 'task_edited', `due date made impossible: ${JSON.stringify(june31.run)}`);
  const before = { ...EARLIER, addressed_at: '2026-07-01T12:00:00Z' };
  const badRequest = await runWith(t, (ws) => rework(ws, { requests: [{ ...before, addressed_at: '2026-06-31T12:00:00Z' }, { ...OPEN, status: 'addressed', addressed_at: new Date().toISOString() }] }), { change_requests: [before, OPEN] });
  assert.equal(badRequest.run?.status, 'incomplete', `earlier request given an impossible date: ${JSON.stringify(badRequest.run)}`);
  // The same, unquoted: the YAML parser would roll it over to July 1 before any parsed check.
  const unquotedBad = await runWith(t, async (ws) => {
    await rework(ws, { requests: [{ ...before, addressed_at: '2026-06-31T12:00:00Z' }, { ...OPEN, status: 'addressed', addressed_at: new Date().toISOString() }] });
    const file = path.join(ws, 'tasks', 'active', ID, 'task.md');
    await fsp.writeFile(file, (await fsp.readFile(file, 'utf-8')).replace(/(['"])2026-06-31T12:00:00Z\1/, '2026-06-31T12:00:00Z'));
    assert.match(await fsp.readFile(file, 'utf-8'), /addressed_at: 2026-06-31T12:00:00Z$/m, 'the test writes it unquoted');
  }, { change_requests: [before, OPEN] });
  assert.equal(unquotedBad.run?.status, 'incomplete', `unquoted impossible date: ${JSON.stringify(unquotedBad.run)}`);
  for (const [label, value, extra] of [['one-digit month', '2026-6-31T12:00:00Z', {}], ['same text elsewhere', '2026-06-31T12:00:00Z', { note: '2026-06-31T12:00:00Z' }]] as const) {
    const masked = await runWith(t, async (ws) => {
      await rework(ws, { requests: [{ ...before, addressed_at: 'PLACEHOLDER' }, { ...OPEN, status: 'addressed', addressed_at: new Date().toISOString() }] });
      const file = path.join(ws, 'tasks', 'active', ID, 'task.md');
      await fsp.writeFile(file, (await fsp.readFile(file, 'utf-8')).replace(/(['"]?)PLACEHOLDER\1/, value));
    }, { change_requests: [before, OPEN], ...extra });
    assert.equal(masked.run?.status, 'incomplete', `${label}: ${JSON.stringify(masked.run)}`);
  }
  const odd = await runWith(t, (ws) => rework(ws, { data: { preferred_agent: { bad: true } } }));
  assert.equal(odd.run?.reason, 'task_edited', 'only a plain agent name may be added');
  // An unquoted timestamp (read back as a date) is a valid save.
  const unquoted = await runWith(t, (ws) => rework(ws, { data: { updated_at: new Date() } }));
  assert.equal(unquoted.run?.status, 'succeeded', `unquoted updated_at: ${JSON.stringify(unquoted.run)}`);
  const named = await runWith(t, (ws) => rework(ws, { data: { preferred_agent: 'another-agent' } }), { preferred_agent: 'executive-report-writer' });
  assert.equal(named.run?.reason, 'task_edited', 'a named agent may not be changed');
});

test('a rework needs exactly one new entry in the run logs folder', posix, async (t) => {
  for (const [label, o] of [['two new logs', { secondLog: true }], ['a log and another file', { strayLogFile: true }]] as const) {
    const { run } = await runWith(t, (ws) => rework(ws, o));
    assert.equal(run?.status, 'incomplete', label);
    assert.equal(run?.reason, 'extra_log', `${label}: ${JSON.stringify(run)}`);
  }
});

test('a rework that passed its check is checked again right before it is recorded as a success', posix, async (t) => {
  try {
    TaskRunService.testHooks.afterVerdict = (ws) => removeKept(ws);
    const lost = await runWith(t, (ws) => rework(ws));
    assert.equal(lost.run?.status, 'incomplete', `kept copy lost after the check: ${JSON.stringify(lost.run)}`);
    assert.equal(lost.run?.reason, 'copy_lost');
    assert.equal(lost.run?.kept, false);
    // The file replaced by another of the same size after the check: never a success.
    TaskRunService.testHooks.afterVerdict = (ws) => fsp.writeFile(path.join(ws, FILE), '# Fictional plan\n\nShoRt.\n');
    const swapped = await runWith(t, (ws) => rework(ws));
    assert.equal(swapped.run?.status, 'incomplete', `file changed after the check: ${JSON.stringify(swapped.run)}`);
    assert.equal(swapped.run?.reason, 'changed_while_checking');
    // The kept copy removed only after the last check (around the final seal): never recorded as a success.
    let calls = 0;
    TaskRunService.testHooks.afterVerdict = undefined;
    const proto = TaskRunService.prototype as unknown as { reworkSeal: (...a: unknown[]) => Promise<string | null> };
    const original = proto.reworkSeal;
    proto.reworkSeal = async function (this: unknown, ...a: unknown[]) {
      calls += 1;
      if (calls === 3) await removeKept(process.env.ESB_WORKSPACE_PATH!);
      return original.apply(this, a);
    };
    try {
      const late = await runWith(t, (ws) => rework(ws));
      assert.notEqual(late.run?.status, 'succeeded', `kept copy lost at the last moment: ${JSON.stringify(late.run)}`);
      assert.equal(late.run?.kept, false, 'and the record says the copy is not intact');
      // The task file edited at the last moment: never recorded as a success.
      calls = 0;
      proto.reworkSeal = async function (this: unknown, ...a: unknown[]) {
        calls += 1;
        if (calls === 3) await editTask(process.env.ESB_WORKSPACE_PATH!, (d) => ({ ...d, title: 'Late edit' }));
        return original.apply(this, a);
      };
      const edited = await runWith(t, (ws) => rework(ws));
      assert.equal(edited.run?.status, 'incomplete', `late task edit: ${JSON.stringify(edited.run)}`);
      assert.equal(edited.run?.reason, 'changed_while_checking');
      proto.reworkSeal = original;
      // A change between the two reads of the last seal (the output overwritten): caught.
      const once = TaskRunService.prototype as unknown as { reworkSealOnce: (...a: unknown[]) => Promise<string | null> };
      const originalOnce = once.reworkSealOnce;
      let n = 0;
      once.reworkSealOnce = async function (this: unknown, ...a: unknown[]) {
        n += 1;
        if (n === 6) await fsp.writeFile(path.join(process.env.ESB_WORKSPACE_PATH!, FILE), '# Fictional plan\n\nLate.\n');
        return originalOnce.apply(this, a);
      };
      try {
        const between = await runWith(t, (ws) => rework(ws));
        assert.notEqual(between.run?.status, 'succeeded', `changed between the two reads: ${JSON.stringify(between.run)}`);
      } finally {
        once.reworkSealOnce = originalOnce;
      }
    } finally {
      proto.reworkSeal = original;
    }
  } finally {
    TaskRunService.testHooks.afterVerdict = undefined;
  }
});

test('a folder reads as empty only when it alone is missing under a folder that is there', posix, async (t) => {
  const ws = await workspace(t);
  const dir = path.join(ws, 'tasks', 'active', ID);
  assert.deepEqual(await folderNames(ws, path.join(dir, 'nothing-here')), [], 'missing leaf under a real folder: empty');
  assert.equal(await folderNames(ws, path.join(dir, 'gone', 'executions')), null, 'missing parent: unknown, not empty');
  await fsp.writeFile(path.join(dir, 'plain'), 'x');
  assert.equal(await folderNames(ws, path.join(dir, 'plain', 'executions')), null, 'parent is a file: unknown');
});

test('a rework counts entries in the run logs folder by name: a folder added is extra, and a full folder still takes the one new log', posix, async (t) => {
  const dir = (ws: string) => path.join(ws, 'tasks', 'active', ID, 'executions');
  const extra = await runWith(t, async (ws) => { await rework(ws); await fsp.mkdir(path.join(dir(ws), 'extra')); });
  assert.equal(extra.run?.reason, 'extra_log', `a folder next to the log: ${JSON.stringify(extra.run)}`);
  const onlyFolder = await runWith(t, async (ws) => { await rework(ws, { log: false }); await fsp.mkdir(path.join(dir(ws), 'extra')); });
  assert.equal(onlyFolder.run?.reason, 'no_new_log', `a folder and no log: ${JSON.stringify(onlyFolder.run)}`);
  // 200 earlier logs (the most a rework accepts): the one new log still makes it a success.
  const ws = await workspace(t);
  for (let i = 0; i < 199; i++) await fsp.writeFile(path.join(dir(ws), `2026-05-${String(1 + (i % 28)).padStart(2, '0')}T00-00-${String(i).padStart(3, '0')}Z.md`), 'Earlier fictional log.\n');
  const fake = fakeAdapter();
  const service = new TaskRunService(fake.adapter);
  await service.start(ID, await seen(fake));
  await rework(ws);
  fake.runs[0]!.done(success);
  assert.ok(await idle());
  const run = await readTaskRun(ws, ID);
  assert.equal(run?.status, 'succeeded', `200 earlier logs: ${JSON.stringify(run)}`);
});
