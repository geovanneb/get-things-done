/**
 * Unit tests for the files check on a task in review. Run with `npm run test:output-check --workspace=ui`.
 */
import { checkedIds, findingMessage, formatName, matchesSaved, showOutputCheck, type OutputCheckResult } from './outputCheck';
import type { Translate } from '../../../server/src/i18n/messages';

let failures = 0;
function check(name: string, ok: boolean, detail = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  ' + detail : ''}`);
  if (!ok) failures++;
}

check('shown for a saved task in review', showOutputCheck({ status: 'in_review' }, { dirty: false, readOnly: false }) && showOutputCheck({ status: 'review' }, { dirty: false, readOnly: false }));
check('hidden with unsaved changes', !showOutputCheck({ status: 'in_review' }, { dirty: true, readOnly: false }));
check('hidden on an archived or gone task', !showOutputCheck({ status: 'in_review' }, { dirty: false, readOnly: true }));
check('hidden outside review', !showOutputCheck({ status: 'in_progress' }, { dirty: false, readOnly: false }) && !showOutputCheck({ status: 'done' }, { dirty: false, readOnly: false }));

const deliverables = [
  { id: 'DEL-01', status: 'complete' as const },
  { id: 'DEL-02', status: 'cancelled' as const },
  { id: '<b>', status: 'pending' as const },
  { status: 'pending' as const },
];
const ids = checkedIds(deliverables);
check('ids as the server labels them, cancelled left out', ids.join(',') === 'DEL-01,#3,#4', ids.join(','));

const result: OutputCheckResult = { status: 'in_review', deliverables: ['DEL-01', '#3', '#4'], findings: [], latest_log: null };
check('a result for the saved task is shown', matchesSaved(result, { status: 'in_review', deliverables, updated_at: '' }));
check('not after the status changed', !matchesSaved(result, { status: 'in_progress', deliverables, updated_at: '' }));
check('not after a deliverable was added', !matchesSaved(result, { status: 'in_review', deliverables: [...deliverables, { id: 'DEL-05', status: 'pending' }], updated_at: '' }));
const saved = { status: 'in_review' as const, deliverables, updated_at: '2026-12-01T10:00:00Z' };
check('same save is shown', matchesSaved({ ...result, updated_at: '2026-12-01T10:00:00.000Z' }, saved));
check('not for an older save', !matchesSaved({ ...result, updated_at: '2026-12-01T09:00:00.000Z' }, saved));
check('not after the order changed', !matchesSaved({ ...result, deliverables: ['#3', 'DEL-01', '#4'] }, { status: 'in_review', deliverables, updated_at: '' }));

check('everyday format names', formatName('PPTX') === 'PowerPoint' && formatName('pdf') === 'PDF' && formatName('odt') === null);
// A stand-in translator that shows the key and its values, so the test checks which message is chosen.
const t = ((key: string, values: Record<string, unknown> = {}) => `${key} ${JSON.stringify(values)}`) as unknown as Translate;
const m1 = findingMessage({ code: 'file_missing', deliverable: 'DEL-02', format: 'pdf' }, null, t);
check('a missing PDF names the format', m1 === 'outputCheck.fileMissing {"id":"DEL-02","format":"PDF"}', m1);
const m2 = findingMessage({ code: 'file_missing', deliverable: 'DEL-02', format: null }, null, t);
check('an unknown format reads without one', m2 === 'outputCheck.fileMissingNoFormat {"id":"DEL-02"}', m2);
const m3 = findingMessage({ code: 'format_unverified', deliverable: 'DEL-02', format: 'pptx' }, null, t);
check('format not verified has one message', m3.startsWith('outputCheck.formatUnverified '), m3);
check('counts are passed on', findingMessage({ code: 'open_change_requests', count: 2 }, null, t) === 'outputCheck.openChangeRequests {"count":2}');
check('an undated log cannot tell', findingMessage({ code: 'log_before_feedback' }, { at: null }, t).startsWith('outputCheck.logUndatedBeforeFeedback '));
check('a dated older log says so', findingMessage({ code: 'log_before_feedback' }, { at: '2026-12-01T00:00:00.000Z' }, t).startsWith('outputCheck.logBeforeFeedback '));

if (failures) { console.error(`${failures} failed`); process.exit(1); }
console.log('all passed');
