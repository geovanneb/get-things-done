import assert from 'node:assert/strict';
import test from 'node:test';
import { planTaskPublication, type PublishInput } from '../src/services/taskPublishPlan';

const file = (path: string, content = 'sample') => ({ path, kind: 'file' as const, bytes: Buffer.from(content) });
const dir = (path: string) => ({ path, kind: 'directory' as const });
const old = 'deliverables/report.md';
const prefix = 'tasks/active/TASK-2026-0001/';
const log = file('executions/2026-12-19T10-00-01-000Z.md');

function fixture(rework = false, extra: PublishInput['baseline']['entries'] = []): PublishInput {
  const baseline = { revision: 'v1', entries: [file('task.md'), dir('notes'), file('notes/input'),
    dir('deliverables'), dir('executions'), dir('backups'), ...extra,
    ...(rework ? [file(old, 'old text'), file('executions/previous.md')] : [])] };
  return {
    baseline, current: structuredClone(baseline), afterRun: structuredClone(baseline),
    task: {
      id: 'TASK-2026-0001', status: rework ? 'in_progress' : 'ready', updated_at: '2026-12-18T10:00:00Z',
      requests: rework ? [{ id: 'C1', status: 'addressed' }, { id: 'C2', status: 'open' }] : [],
      rows: [{ id: 'DEL-01', format: 'md', template_ref: 'report',
        status: rework ? 'complete' : 'pending', file_path: rework ? prefix + old : undefined }],
    },
    started: Date.parse('2026-12-19T10:00:00Z'), finished: Date.parse('2026-12-19T10:00:02Z'),
    staged: [file('DEL-01/report.md', 'new text'), log],
  };
}

test('maps files by frozen row ID in task order and leaves inputs untouched', () => {
  const input = fixture();
  input.task.rows = [...input.task.rows, { ...input.task.rows[0], id: 'DEL-02', format: 'html' }];
  input.staged = [file('DEL-02/view.html', '<p>Report</p>'), ...input.staged];
  const before = structuredClone(input);
  const plan = planTaskPublication(input);
  assert.ok(plan.ok);
  assert.deepEqual(plan.edits.rows.map(r => r.file_path), [prefix + old, prefix + 'deliverables/view.html']);
  assert.equal(plan.edits.request, undefined);
  assert.equal(plan.archive, undefined);
  assert.equal(plan.log.destination, log.path);
  assert.equal(plan.revision, 'v1');
  assert.deepEqual(structuredClone(input), before);
});

for (const rename of [false, true]) {
  test('archives the frozen original before ' + (rename ? 'retirement' : 'replacement'), () => {
    const input = fixture(true);
    if (rename) input.staged = [file('DEL-01/report_261219.md'), log];
    const plan = planTaskPublication(input);
    assert.ok(plan.ok);
    assert.equal(plan.archive?.source, old);
    assert.equal(plan.archive?.destination, 'backups/report.md');
    assert.equal(plan.archive?.retireOriginal, rename);
    assert.equal(plan.outputs[0].mode, rename ? 'create' : 'replace');
    assert.notEqual(plan.archive?.sha256, plan.outputs[0].sha256);
    assert.deepEqual(plan.edits.request, { id: 'C2', status: 'addressed', addressed_at: '2026-12-19T10:00:02.000Z' });
    const collision = fixture(true, [file('backups/REPORT.md', 'old text')]);
    assert.deepEqual(planTaskPublication({ ...collision, staged: input.staged }), { ok: false, reason: 'name_taken' });
  });
}

test('rejects same-size edits, changed revision, missing paths, links and extra inputs', () => {
  for (const key of ['afterRun', 'current'] as const) {
    const input = fixture(true);
    const { entries } = input[key];
    for (const changed of [
      { revision: 'v2', entries }, { revision: 'v1', entries: entries.slice(1) },
      ...entries.map(e => ({ revision: 'v1', entries: entries.map(x => x === e
        ? e.bytes ? file(e.path, 'x'.repeat(e.bytes.length)) : { ...e, kind: 'unsafe' as const } : x) })),
      { revision: 'v1', entries: [...entries, file('notes/new')] },
    ]) {
      assert.deepEqual(planTaskPublication({ ...input, [key]: changed }),
        { ok: false, reason: key === 'current' ? 'changed_meanwhile' : 'inputs_changed' });
    }
  }
});

test('rejects stale results, invalid names, unsafe files, bad logs and extra staging entries', () => {
  const input = fixture(true);
  const [output] = input.staged;
  for (const staged of [
    [], [output], [output, log, file('other')], [output, output], [output, file(log.path, ' ')],
    [output, file('executions/2026-12-19T09-59-59-000Z.md')], [output, file('executions/2026-12-19T10-00-03-000Z.md')],
    [file(output.path, ' old\ntext '), log], [file(output.path, ' '), log],
    [{ ...output, kind: 'unsafe' as const }, log], [{ ...output, bytes: Buffer.from([255]) }, log],
    [{ ...output, bytes: Buffer.alloc(5 * 1024 * 1024 + 1, 65) }, log],
    ...['REPORT.md', '../escape.md', 'a\\b.md', '.hidden.md', 'note.html', 'x.md:stream.md'].map(n => [file('DEL-01/' + n), log]),
    [file('DEL-02/report.md'), log],
  ]) assert.equal(planTaskPublication({ ...input, staged }).ok, false);
});

test('refuses equivalent names, duplicate IDs and unsupported row or request shapes', () => {
  const input = fixture();
  const row = input.task.rows[0];
  input.task.rows = [row, { ...row, id: 'DEL-02' }];
  input.staged = [file('DEL-01/café.md'), file('DEL-02/cafe\u0301.md'), log];
  assert.deepEqual(planTaskPublication(input), { ok: false, reason: 'name_taken' });
  for (const patch of [{ format: 'pdf' }, { format: 'docx' }, { fill_file: 'form.md' }, { status: 'cancelled' }]) {
    const first = fixture();
    first.task.rows = [{ ...row, ...patch }];
    assert.deepEqual(planTaskPublication(first), { ok: false, reason: 'unsupported_task' });
  }
  input.task.rows = [row, { ...row, id: 'del-01' }];
  input.staged = [file('DEL-01/a.md'), file('del-01/b.md'), log];
  assert.equal(planTaskPublication(input).ok, false);
  const update = fixture(true);
  update.task.requests = [...update.task.requests, { id: 'C3', status: 'open' }];
  assert.equal(planTaskPublication(update).ok, false);
});

test('reserves room for the log and archive and refuses incomplete histories', () => {
  for (const entries of [
    Array.from({ length: 200 }, (_, i) => file('backups/' + i)),
    Array.from({ length: 199 }, (_, i) => file('executions/' + i)),
    [file('executions/empty.md', '')], [dir('backups/other')], [file('Backups/report.md')],
  ]) assert.equal(planTaskPublication(fixture(true, entries)).ok, false);
});
