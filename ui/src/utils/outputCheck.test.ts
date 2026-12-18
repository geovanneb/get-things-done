/**
 * Unit tests for the files check on a task in review. Run with `npm run test:output-check --workspace=ui`.
 */
import { checkedIds, findingMessage, formatName, inputsFingerprint, matchesSaved, showOutputCheck, type OutputCheckResult } from './outputCheck';
import { inputsFingerprint as serverFingerprint } from '../../../server/src/services/outputCheck';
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
check('not when only the page has a save date', !matchesSaved({ ...result, updated_at: null }, saved));
check('not when only the check has a save date', !matchesSaved({ ...result, updated_at: '2026-12-01T10:00:00.000Z' }, { ...saved, updated_at: '' }));
const linked = [{ id: 'DEL-01', status: 'complete' as const, format: 'pdf', file_path: 'tasks/active/T/deliverables/a.pdf' }, { id: 'DEL-02', status: 'cancelled' as const }];
const fp = inputsFingerprint(linked);
check('page and server compute the same fingerprint', fp === serverFingerprint([['DEL-01', 'complete', 'tasks/active/T/deliverables/a.pdf', 'pdf']]), fp);
const undated = { status: 'in_review' as const, deliverables: linked, updated_at: '' };
const linkedResult: OutputCheckResult = { status: 'in_review', deliverables: ['DEL-01'], findings: [], latest_log: null, updated_at: null, inputs: fp };
check('an undated task matches the same inputs', matchesSaved(linkedResult, undated));
check('not after the file link changed under the same id', !matchesSaved(linkedResult, { ...undated, deliverables: [{ ...linked[0]!, file_path: 'tasks/active/T/deliverables/b.pdf' }, linked[1]!] }));
check('not after only the expected format changed', !matchesSaved(linkedResult, { ...undated, deliverables: [{ ...linked[0]!, format: 'docx' }, linked[1]!] }));
const fill = [{ id: 'DEL-03', status: 'complete' as const, fill_file: 'sheet.xlsx', format: 'xlsx', file_path: 'tasks/active/T/deliverables/sheet.xlsx' }];
check('a fill-file row as the task page reads it matches the server', inputsFingerprint(fill) === serverFingerprint([['DEL-03', 'complete', 'tasks/active/T/deliverables/sheet.xlsx', 'xlsx']]));
check('not after a row status changed', !matchesSaved(linkedResult, { ...undated, deliverables: [{ ...linked[0]!, status: 'pending' }, linked[1]!] }));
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
check('a damaged PDF has its own message', findingMessage({ code: 'pdf_damaged', deliverable: 'DEL-03' }, null, t) === 'outputCheck.pdfDamaged {"id":"DEL-03"}', findingMessage({ code: 'pdf_damaged', deliverable: 'DEL-03' }, null, t));
check('counts are passed on', findingMessage({ code: 'open_change_requests', count: 2 }, null, t) === 'outputCheck.openChangeRequests {"count":2}');
check('an undated log cannot tell', findingMessage({ code: 'log_before_feedback' }, { at: null }, t).startsWith('outputCheck.logUndatedBeforeFeedback '));
check('a dated older log says so', findingMessage({ code: 'log_before_feedback' }, { at: '2026-12-01T00:00:00.000Z' }, t).startsWith('outputCheck.logBeforeFeedback '));

if (failures) { console.error(`${failures} failed`); process.exit(1); }
console.log('all passed');
