/**
 * Unit tests for a task's deliverable steps. Run with `npm run test:deliverable-progress --workspace=ui`.
 */
import { taskProgress, QUIET_AFTER_MINUTES, type ProgressTask, type TaskWorkProgress } from './deliverableProgress';

let failures = 0;
function check(name: string, ok: boolean, detail = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  ' + detail : ''}`);
  if (!ok) failures++;
}

const NOW = Date.parse('2026-06-01T12:00:00Z');
const ago = (min: number) => new Date(NOW - min * 60_000).toISOString();
const disk = (files: Array<[string, number]>, lastMin = 1): TaskWorkProgress => ({
  deliverable_files: files.map(([name, min]) => ({ name, modified: ago(min) })),
  execution_logs: 0,
  last_activity_at: ago(lastMin),
});
const task = (status: string, deliverables: ProgressTask['deliverables'], extra: Partial<ProgressTask> = {}): ProgressTask =>
  ({ status, deliverables, ...extra });
const pending = (id: string) => ({ id, status: 'pending' });

// Not started, and In Progress without a file: never "working", only what the status says.
{
  const r = taskProgress(task('backlog', [pending('DEL-01')]), disk([]), NOW);
  check('backlog, no file: not started', r.rows.get('DEL-01')!.step === 'not_started' && r.quiet_minutes === null);
  const moved = taskProgress(task('in_progress', [pending('DEL-01')], { start_date: ago(2) }), disk([], 2), NOW);
  check('in progress, no file: in progress', moved.rows.get('DEL-01')!.step === 'in_progress' && moved.quiet_minutes === null);
}

// Quiet: only for In Progress, for the task, with the minutes since the last change.
{
  const quiet = taskProgress(task('in_progress', [pending('DEL-01')]), disk([], QUIET_AFTER_MINUTES + 5), NOW);
  check('in progress, quiet: minutes said', quiet.quiet_minutes === QUIET_AFTER_MINUTES + 5, String(quiet.quiet_minutes));
  const blocked = taskProgress(task('blocked', [pending('DEL-01')]), disk([], 120), NOW);
  check('not in progress: never quiet', blocked.quiet_minutes === null);
}

// Handed in for review: open deliverables get no step and other files are not reported.
{
  const r = taskProgress(task('in_review', [pending('DEL-01')]), disk([['notes-en.pdf', 5]], 120), NOW);
  check('handed in: no step, no other files', !r.rows.has('DEL-01') && r.other_files === null);
}

// A file named after the deliverable: draft saved, with the newest time; others untouched.
{
  const r = taskProgress(task('in_progress', [pending('DEL-01'), pending('DEL-02')]), disk([['DEL-01_260601.pptx', 3], ['del-01_260601.pdf', 1]]), NOW);
  check('named file: draft saved, newest time', r.rows.get('DEL-01')!.step === 'draft_saved' && r.rows.get('DEL-01')!.file_saved_at === ago(1));
  check('another deliverable is not moved', r.rows.get('DEL-02')!.step === 'in_progress');
  check('no other files', r.other_files === null);
}

// A subject-named file: the only open deliverable's when saved after work began; otherwise said once for the task.
{
  const fresh = taskProgress(task('in_progress', [pending('DEL-01')], { start_date: ago(10) }), disk([['plan-overview-en_260601.pdf', 4]]), NOW);
  check('one open, saved after start: its draft', fresh.rows.get('DEL-01')!.step === 'draft_saved' && fresh.other_files === null);
  const old = taskProgress(task('in_progress', [pending('DEL-01')], { start_date: ago(10) }), disk([['plan-overview-en_260101.pdf', 600]]), NOW);
  check('one open, saved before start: not its draft', old.rows.get('DEL-01')!.step === 'in_progress' && old.other_files?.count === 1);
  const noStart = taskProgress(task('in_progress', [pending('DEL-01')]), disk([['plan-overview-en_260601.pdf', 4]]), NOW);
  check('no start date: not claimed', noStart.rows.get('DEL-01')!.step === 'in_progress' && noStart.other_files?.count === 1);
  const many = taskProgress(task('in_progress', [pending('DEL-01'), pending('DEL-02')], { start_date: ago(10) }), disk([['plan-overview-en_260601.pdf', 4]]), NOW);
  check('several open: said once for the task', many.rows.get('DEL-01')!.step === 'in_progress' && many.rows.get('DEL-02')!.step === 'in_progress' && many.other_files?.count === 1);
}

// A finished deliverable: complete; its file (and its PDF copy) neither moves the others nor counts as other.
{
  const r = taskProgress(task('in_progress', [
    { id: 'DEL-01', status: 'complete', file_path: 'tasks/active/T/deliverables/plan-deck-en_260601.pptx' },
    pending('DEL-02'),
  ], { start_date: ago(60) }), disk([['plan-deck-en_260601.pptx', 30], ['plan-deck-en_260601.pdf', 29]]), NOW);
  check('finished: complete, file there', r.rows.get('DEL-01')!.step === 'complete' && !r.rows.get('DEL-01')!.missing_file);
  check('its files are not the open one\'s', r.rows.get('DEL-02')!.step === 'in_progress' && r.other_files === null);
  const gone = taskProgress(task('in_review', [{ id: 'DEL-01', status: 'complete', file_path: 'tasks/active/T/deliverables/plan.pdf' }]), disk([]), NOW);
  check('complete but the file is gone: said', gone.rows.get('DEL-01')!.missing_file);
}

// Changes requested on a finished deliverable: the saved file is the previous version until a newer one is saved.
{
  const done = { id: 'DEL-01', status: 'complete', file_path: 'tasks/active/T/deliverables/DEL-01_260601.pdf' };
  const asked = { change_requests: [{ requested_at: ago(20), status: 'open' }] };
  const before = taskProgress(task('in_progress', [done], asked), disk([['DEL-01_260601.pdf', 60]]), NOW);
  check('rework, nothing new: previous version', before.rows.get('DEL-01')!.step === 'in_progress' && before.rows.get('DEL-01')!.previous_version);
  const after = taskProgress(task('in_progress', [done], asked), disk([['DEL-01_260601.pdf', 5]]), NOW);
  check('rework, newer file: draft saved', after.rows.get('DEL-01')!.step === 'draft_saved' && !after.rows.get('DEL-01')!.previous_version);
  const goneInRework = taskProgress(task('in_progress', [done], asked), disk([]), NOW);
  check('rework, file gone: said', goneInRework.rows.get('DEL-01')!.previous_version && goneInRework.rows.get('DEL-01')!.missing_file);
  const addressed = taskProgress(task('in_review', [done], { change_requests: [{ requested_at: ago(20), status: 'addressed' }] }), disk([['DEL-01_260601.pdf', 5]]), NOW);
  check('addressed: complete again', addressed.rows.get('DEL-01')!.step === 'complete');
}

// Cancelled and id-less deliverables are left out.
{
  const r = taskProgress(task('in_progress', [{ id: 'DEL-01', status: 'cancelled' }, { status: 'pending' }, pending('DEL-03')]), disk([]), NOW);
  check('cancelled and id-less left out', !r.rows.has('DEL-01') && r.rows.size === 1);
}

if (failures) {
  console.error(`\n${failures} failing`);
  process.exit(1);
}
console.log('\nAll deliverable progress checks passed.');
