import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { checkTaskOutputs } from '../src/services/outputCheck';
import { checkProposedTask } from '../src/services/proposedTask';
import type { PublishInput } from '../src/services/taskPublishPlan';
import { parseMarkdown, stringifyMarkdown } from '../src/utils/markdown';

const id = 'TASK-2026-0001';
const start = '2026-12-20T01:00:00.000Z';
const updated_at = '2026-12-19T01:00:00.000Z';
const previous = 'deliverables/old.md';
const file = (path: string, body: string) => ({ path, kind: 'file' as const, bytes: Buffer.from(body) });
const dir = (path: string) => ({ path, kind: 'directory' as const });

function fixture(rework = false, override = {}): PublishInput {
  const row = { id: 'DEL-01', status: rework ? 'complete' : 'pending', template_ref: 'note', format: 'md',
    ...(rework ? { file_path: 'tasks/active/' + id + '/' + previous } : {}) };
  const requests = rework ? [{ id: 'change', requested_at: updated_at, status: 'open' }] : [];
  const status = rework ? 'in_progress' : 'ready';
  const data = { id, status, updated_at, deliverables: [{ ...row, title: 'Note' }], extra: { version: 7 },
    change_requests: requests.map(r => ({ ...r, feedback: 'More detail', request_id: 'once' })), ...override };
  const source = file('task.md', stringifyMarkdown('Keep the entire body.\n', data));
  const revision = createHash('sha256').update(source.bytes).digest('hex').slice(0, 32);
  const baseline = { revision, entries: [source, dir('deliverables'), dir('executions'),
    ...(rework ? [file(previous, 'old'), file('executions/2027-01-01T00-00-00-000Z.md', 'future')] : [])] };
  return {
    task: { id, status, updated_at, rows: [row], requests }, outcome: { clean: true, denials: 0 },
    baseline, afterRun: structuredClone(baseline), current: structuredClone(baseline),
    staged: [file('DEL-01/new.md', 'new'), file('executions/2026-12-20T01-00-01-000Z.md', 'log')],
    started: Date.parse(start), finished: Date.parse(start) + 2000,
  };
}

for (const rework of [false, true]) {
  test('projected ' + (rework ? 'rework' : 'first run') + ' agrees with a fictional on-disk check', async t => {
    const input = fixture(rework);
    const before = structuredClone(input);
    const result = await checkProposedTask(input);
    assert.ok(result.ok);
    assert.equal(result.outputCheck, 'passed');
    assert.deepEqual(structuredClone(input), before);
    const { data, content } = parseMarkdown(result.candidate);
    assert.equal(content, 'Keep the entire body.\n');
    assert.deepEqual(data.extra, { version: 7 });
    assert.equal(data.deliverables[0].title, 'Note');
    assert.equal(data.status, 'in_review');
    assert.equal(createHash('sha256').update(result.candidate).digest('hex'), result.candidateSha256);
    if (rework) {
      assert.equal(data.change_requests[0].feedback, 'More detail');
      assert.equal(data.change_requests[0].request_id, 'once');
      assert.equal(data.change_requests[0].status, 'addressed');
      assert.equal(result.archive?.retireOriginal, true);
    } else assert.equal(data.start_date, start);

    const old = process.env.ESB_WORKSPACE_PATH;
    const ws = await mkdtemp(join(tmpdir(), 'gtd-projected-'));
    process.env.ESB_WORKSPACE_PATH = ws;
    t.after(async () => {
      if (old === undefined) delete process.env.ESB_WORKSPACE_PATH; else process.env.ESB_WORKSPACE_PATH = old;
      await rm(ws, { recursive: true, force: true });
    });
    const root = join(ws, 'tasks', 'active', id);
    for (const name of ['deliverables', 'executions', 'backups']) await mkdir(join(root, name), { recursive: true });
    await writeFile(join(root, 'task.md'), result.candidate);
    await writeFile(join(root, result.outputs[0].destination), input.staged[0].bytes!);
    await writeFile(join(root, result.log.destination), input.staged[1].bytes!);
    if (result.archive) await writeFile(join(root, result.archive.destination), 'old');
    if (rework) await writeFile(join(root, 'executions/2027-01-01T00-00-00-000Z.md'), 'future');
    assert.deepEqual((await checkTaskOutputs(id)).findings, []);
    for (const content of [' '.repeat(4096) + 'x', '\uFEFF' + ' '.repeat(4093) + 'x']) {
      input.staged = [file('DEL-01/new.md', content), input.staged[1]];
      assert.deepEqual(await checkProposedTask(input), { ok: false, reason: 'invalid_output' });
      await writeFile(join(root, result.outputs[0].destination), content);
      assert.deepEqual((await checkTaskOutputs(id)).findings.map(f => f.code), ['file_empty']);
    }
  });
}

test('rejects stale projections, revision mismatch and malformed history without returning task text', async () => {
  const invalid = { ok: false, reason: 'invalid_task' };
  for (const override of [{ id: 'TASK-2026-0002' }, { status: 'done' }, { updated_at: '2026-02-30T01:00:00Z' },
    { change_requests: [{}] }, { deliverables: [] }, { deliverables: [{ ...fixture().task.rows[0], template_ref: 'other' }] }])
    assert.deepEqual(await checkProposedTask(fixture(false, override)), invalid);
  const input = fixture(true);
  for (const snap of [input.current, input.afterRun, input.baseline]) snap.revision = 'stale';
  assert.deepEqual(await checkProposedTask(input), invalid);
  const change = fixture(true);
  change.task.requests = [{ ...change.task.requests[0], id: 'replacement' }];
  assert.deepEqual(await checkProposedTask(change), invalid);
});

test('does not let older logs mask a stale new log or a refusal', async () => {
  const input = fixture(true);
  input.staged = [input.staged[0], file('executions/2026-12-19T01-00-00-000Z.md', 'old')];
  assert.deepEqual(await checkProposedTask(input), { ok: false, reason: 'invalid_log' });
  input.outcome.denials = 1;
  assert.deepEqual(await checkProposedTask(input), { ok: false, reason: 'run_not_clean' });
});

test('rechecking after a same-size substitution invalidates the old binding', async () => {
  const input = fixture();
  const first = await checkProposedTask(input);
  assert.ok(first.ok);
  input.staged = [file('DEL-01/new.md', 'two'), input.staged[1]];
  const second = await checkProposedTask(input);
  assert.ok(second.ok);
  assert.notEqual(first.outputs[0].sha256, second.outputs[0].sha256);
  input.current.entries = input.current.entries.map(e => e.path === 'task.md'
    ? file(e.path, Buffer.from(e.bytes!).toString().replace('Note', 'Edit')) : e);
  assert.deepEqual(await checkProposedTask(input), { ok: false, reason: 'changed_meanwhile' });
});

test('a rolled-over date cannot match an otherwise consistent projection', async () => {
  const input = fixture(false, { updated_at: '2026-02-30T01:00:00Z' });
  input.task.updated_at = '2026-03-02T01:00:00.000Z';
  assert.deepEqual(await checkProposedTask(input), { ok: false, reason: 'invalid_task' });
});

test('protects the original and the entire feedback history', async () => {
  for (const [path, body, reason] of [
    ['DEL-01/OLD.md', 'new', 'name_taken'], ['DEL-01/new.md', ' old ', 'unchanged'],
    ['DEL-01/../new.md', 'new', 'invalid_stage'], ['wrong/new.md', 'new', 'invalid_output'],
  ]) {
    const input = fixture(true);
    input.staged = [file(path, body), input.staged[1]];
    assert.deepEqual(await checkProposedTask(input), { ok: false, reason });
  }
  for (const text of ['More detail', 'once']) {
    const input = fixture(true);
    input.afterRun.entries = input.afterRun.entries.map(e => e.path === 'task.md'
      ? file(e.path, Buffer.from(e.bytes!).toString().replace(text, 'x'.repeat(text.length))) : e);
    assert.deepEqual(await checkProposedTask(input), { ok: false, reason: 'inputs_changed' });
  }
});
