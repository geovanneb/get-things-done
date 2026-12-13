/**
 * How the update page shows a dashboard run that ended without succeeding, as the update now needs it said. Rendered
 * to static HTML, so it runs in plain Node. Run with `npm run test:ended-run --workspace=ui`.
 */
import { renderToStaticMarkup } from 'react-dom/server';
import { EndedRunNote } from './AnalysisRun';
import type { AgentRun } from '@/types';

let failures = 0;
function check(name: string, ok: boolean, detail = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail && !ok ? '  ' + detail : ''}`);
  if (!ok) failures++;
}
const run = (over: Partial<AgentRun>): AgentRun => ({
  update_id: 'CU-2026-0001', command: 'analyze', runner: 'claude-code', status: 'failed', started_at: '2026-11-04T09:00:00.000Z',
  ended_at: '2026-11-04T09:05:00.000Z', message: 'The analysis did not finish. Run the analysis again.', refused: 0, turns: null, usage_usd: null,
  reason: { code: 'did_not_finish' }, ...over,
});
type Proposals = Parameters<typeof EndedRunNote>[0]['proposals'];
const html = (r: AgentRun, status: string, proposals: Proposals = [], onReview?: () => void) =>
  renderToStaticMarkup(<EndedRunNote run={r} status={status} proposals={proposals} onReview={onReview} />);
const folded = (out: string, text: string) => {
  const open = out.indexOf('<details');
  return open >= 0 && out.indexOf(text) > open;
};

// A failed analysis: what to do while the update is ready; a folded history line once the analysis was done another way.
const failed = run({});
const ready = html(failed, 'ready');
check('ready: a visible warning that says what to do', ready.includes('role="status"') && ready.includes('Run the analysis again') && !ready.includes('<details'), ready);
for (const status of ['in_review', 'done']) {
  const out = html(failed, status, [{ id: 'P-01', decision: 'accepted', outcome: 'applied' }]);
  check(`${status}: history, nothing to fix, details folded`, out.includes('data-run-history') && !out.includes('role="status"')
    && out.includes('The analysis was completed afterwards') && folded(out, 'It did not finish.') && !out.includes('Run the analysis again'), out);
}

// A failed apply, then back to review: neutral, never "applied afterwards".
const apply = run({ command: 'apply', message: 'The apply did not finish. Apply again.' });
const back = html(apply, 'in_review');
check('a failed apply, then back to review: neutral history', back.includes('went back to an earlier step') && !back.includes('applied afterwards') && !back.includes('Apply again'), back);
const closed = html(apply, 'done', [{ id: 'P-01', decision: 'rejected', outcome: 'skipped' }]);
check('closed without applying: said so', closed.includes('closed without applying changes') && !closed.includes('applied afterwards'), closed);

// What still needs the user stays visible, with the way to check.
const missing = run({ command: 'apply', reason: { code: 'outcomes_missing', proposals: ['P-02'] }, message: 'The update is finished, but these accepted changes are not recorded as applied: P-02.' });
const open = html(missing, 'done', [{ id: 'P-01', decision: 'accepted', outcome: 'applied' }, { id: 'P-02', decision: 'accepted', outcome: '' }], () => {});
check('done with an accepted change not recorded as applied: a visible warning naming it, with Check the changes',
  open.includes('data-run-review') && open.includes('role="status"') && open.includes('P-02') && open.includes('Check the changes') && !open.includes('<details'), open);
const fixed = html(missing, 'done', [{ id: 'P-01', decision: 'accepted', outcome: 'applied' }, { id: 'P-02', decision: 'accepted', outcome: 'applied' }]);
check('once its outcome is recorded: history', fixed.includes('data-run-history') && !fixed.includes('data-run-review'), fixed);
const errored = run({ reason: { code: 'error_at_end' }, said: 'API Error: 529', message: 'Proposals are ready to review, but Claude Code reported an error at the end of the run.' });
const review = html(errored, 'in_review', [], () => {});
check('proposals after an error, in review: a visible warning, the assistant\'s words quoted apart',
  review.includes('data-run-review') && review.includes('Check the proposals carefully') && review.includes('quoted as written') && review.includes('<q>API Error: 529</q>'), review);

// An older record without a reason: its message is kept, labelled as recorded.
const legacy = html(run({ reason: undefined }), 'done');
check('an older record shows its message as recorded, folded', folded(legacy, 'Message as recorded: The analysis did not finish.'), legacy);
check('a run that succeeded shows nothing here', html(run({ status: 'succeeded', reason: undefined }), 'done') === '');

if (failures > 0) {
  console.error(`\n${failures} check(s) failed.`);
  process.exit(1);
}
console.log('\nAll ended run checks passed.');
