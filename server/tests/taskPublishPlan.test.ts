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
    outcome: { clean: true, denials: 0 },
    baseline, current: structuredClone(baseline), afterRun: structuredClone(baseline),
    task: {
      id: 'TASK-2026-0001', status: rework ? 'in_progress' : 'ready', updated_at: '2026-12-18T10:00:00.000Z',
      requests: rework ? [{ id: 'C1', requested_at: '2026-12-18T09:00:00.000Z', status: 'addressed' }, { id: 'C2', requested_at: '2026-12-18T09:00:00.000Z', status: 'open' }] : [],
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
  assert.equal(plan.outputCheck, 'required');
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
    const expected = rename ? 'backups/report.md' : 'backups/2026-12-19T10-00-01-000Z-report.md';
    assert.equal(plan.archive?.destination, expected);
    assert.equal(plan.archive?.retireOriginal, rename);
    assert.equal(plan.outputs[0].mode, rename ? 'create' : 'replace');
    assert.notEqual(plan.archive?.sha256, plan.outputs[0].sha256);
    assert.deepEqual(plan.edits.request, { id: 'C2', status: 'addressed', addressed_at: '2026-12-19T10:00:02.000Z' });
    const collision = fixture(true, [file(expected.replace('report.md', 'REPORT.md'), 'old text')]);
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
  const check = (reason: string, staged: PublishInput['staged']) =>
    assert.deepEqual(planTaskPublication({ ...input, staged }), { ok: false, reason });
  for (const entries of [[], [output], [output, log, file('other')], [output, output]])
    check('invalid_stage', entries);
  for (const bad of [file(log.path, ' '), file('executions/2026-12-19T09-59-59-000Z.md'),
    file('executions/2026-12-19T10-00-03-000Z.md')]) check('invalid_log', [output, bad]);
  check('unchanged', [file(output.path, ' old\ntext '), log]);
  check('name_taken', [file('DEL-01/REPORT.md'), log]);
  for (const name of ['../escape.md', 'a\\b.md', '.hidden.md', 'x.md:stream.md', 'x\u202E.md'])
    check('invalid_stage', [file('DEL-01/' + name), log]);
  for (const bad of [file(output.path, ' '), { ...output, kind: 'unsafe' as const },
    { ...output, bytes: Buffer.from([255]) }, { ...output, bytes: Buffer.alloc(5 * 1024 * 1024 + 1, 65) },
    file('DEL-01/note.html'), file('DEL-02/report.md')]) check('invalid_output', [bad, log]);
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
  assert.deepEqual(planTaskPublication(input), { ok: false, reason: 'unsupported_task' });
  const update = fixture(true);
  update.task.requests = [...update.task.requests, { id: 'C3', requested_at: '2026-12-18T09:00:00.000Z', status: 'open' }];
  assert.deepEqual(planTaskPublication(update), { ok: false, reason: 'unsupported_task' });
});

test('reserves room for the log and archive and refuses incomplete histories', () => {
  for (const entries of [
    Array.from({ length: 200 }, (_, i) => file('backups/' + i)),
    Array.from({ length: 199 }, (_, i) => file('executions/' + i)),
    [file('executions/empty.md', '')], [dir('backups/other')], [file('Backups/report.md')],
  ]) assert.deepEqual(planTaskPublication(fixture(true, entries)), { ok: false, reason: 'invalid_snapshot' });
});

test('run failure or denial takes precedence even with a bad snapshot', () => {
  for (const outcome of [{ clean: false, denials: 0 }, { clean: true, denials: 1 }]) {
    const input = fixture();
    input.outcome = outcome;
    assert.deepEqual(planTaskPublication(input), { ok: false, reason: 'run_not_clean' });
    input.current.revision = 'changed';
    assert.deepEqual(planTaskPublication(input), { ok: false, reason: 'run_not_clean' });
  }
});

test('only valid requests already made when the run began can be addressed', () => {
  const input = fixture(true);
  const [prior, open] = input.task.requests;
  for (const patch of [{ id: '' }, { id: prior.id }, { status: 'other' }, { requested_at: 'invalid' },
    { requested_at: '2026-12-19T10:00:03.000Z' }, { requested_at: '2026-02-30T10:00:00.000Z' }]) {
    input.task.requests = [prior, { ...open, ...patch }];
    assert.deepEqual(planTaskPublication(input), { ok: false, reason: 'unsupported_task' });
  }
  input.task.requests = [prior, { ...open, requested_at: new Date(input.started).toISOString() }];
  assert.ok(planTaskPublication(input).ok);
});

test('checks task timing, reserved IDs and frozen row state', () => {
  const input = fixture();
  for (const patch of [{ finished: input.started - 1 }, { started: 0 }, { finished: Number.MAX_SAFE_INTEGER + 1 }])
    assert.deepEqual(planTaskPublication({ ...input, ...patch }), { ok: false, reason: 'unsupported_task' });
  const first = input.task.rows[0];
  for (const patch of [{ id: 'Executions' }, { file_path: prefix + old }]) {
    input.task.rows = [{ ...first, ...patch }];
    assert.deepEqual(planTaskPublication(input), { ok: false, reason: 'unsupported_task' });
  }
  const update = fixture(true);
  const row = update.task.rows[0];
  update.task.rows = [{ ...row, status: 'pending' }];
  assert.deepEqual(planTaskPublication(update), { ok: false, reason: 'unsupported_task' });
  update.task.rows = [{ ...row, file_path: prefix + 'deliverables/other.md' }];
  assert.deepEqual(planTaskPublication(update), { ok: false, reason: 'invalid_snapshot' });
});

test('first runs require empty folders and exact directory spelling', () => {
  for (const entry of [file(old), log]) {
    assert.deepEqual(planTaskPublication(fixture(false, [entry])), { ok: false, reason: 'invalid_snapshot' });
  }
  const input = fixture();
  for (const snapshot of [input.baseline, input.current, input.afterRun])
    snapshot.entries = snapshot.entries.map(e => e.path === 'deliverables' ? dir('Deliverables') : e);
  assert.deepEqual(planTaskPublication(input), { ok: false, reason: 'invalid_snapshot' });
});

test('accepts the last available history slots, size limits and both log time boundaries', () => {
  const input = fixture(true, [
    ...Array.from({ length: 199 }, (_, i) => file('backups/' + i)),
    ...Array.from({ length: 198 }, (_, i) => file('executions/' + i)),
  ]);
  for (const at of [input.started, input.finished]) {
    const stamp = new Date(at).toISOString().replace(/[:.]/g, '-');
    input.staged = [
      file('DEL-01/report.md', 'a'.repeat(5 * 1024 * 1024)),
      file('executions/' + stamp + '.md', 'b'.repeat(1024 * 1024)),
    ];
    assert.ok(planTaskPublication(input).ok);
  }
  const full = fixture(false, Array.from({ length: 1993 }, (_, i) => file('notes/' + i)));
  assert.deepEqual(planTaskPublication(full), { ok: false, reason: 'over_budget' });
});

test('staged text must pass the same first 4096 bytes check as the task page', () => {
  for (const format of ['md', 'html']) {
    const input = fixture();
    input.task.rows = [{ ...input.task.rows[0], format }];
    const plan = (content: string) => planTaskPublication({
      ...input, staged: [file('DEL-01/report.' + format, content), file(log.path, ' '.repeat(4096) + 'log')],
    });
    assert.ok(plan(' '.repeat(4095) + 'x').ok);
    assert.ok(plan(' '.repeat(4095) + '例').ok);
    for (const blank of [' '.repeat(4096), '\uFEFF' + ' '.repeat(4093)]) {
      assert.deepEqual(plan(blank + 'x'), { ok: false, reason: 'invalid_output' });
    }
  }
});
