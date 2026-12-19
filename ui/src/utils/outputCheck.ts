import type { Task } from '@/types';
import type { Translate } from '../../../server/src/i18n/messages';

/**
 * The files check on a task in review (#585, part 4): what the server's GET /api/tasks/:id/output-check returns, and
 * the pure rules for when the page shows it and how each finding reads. The check is basic and read-only; it never
 * blocks a status and says nothing about the content.
 */

export type OutputFinding =
  | { code: 'no_rows' | 'no_run_log' | 'log_before_feedback' }
  | { code: 'not_complete' | 'no_file_path' | 'link_unverified' | 'office_encrypted' | 'pdf_damaged' | 'unreadable'; deliverable: string }
  | { code: 'file_missing' | 'file_empty' | 'wrong_format' | 'format_unverified'; deliverable: string; format: string | null }
  | { code: 'open_change_requests' | 'unknown_change_requests'; count: number };

export interface OutputCheckResult {
  status: string;
  updated_at?: string | null;
  inputs?: string;
  deliverables: string[];
  findings: OutputFinding[];
  latest_log: { at: string | null } | null;
}

/** Statuses that mean "waiting for review". */
const REVIEW = new Set(['in_review', 'review']);
const ID = /^[A-Za-z0-9_-]{1,40}$/;

/** Shown for a saved, editable task in review; never on a draft with unsaved changes, an archived or a gone task. */
export function showOutputCheck(task: Pick<Task, 'status'>, opts: { dirty: boolean; readOnly: boolean }): boolean {
  return !opts.dirty && !opts.readOnly && REVIEW.has(task.status);
}

/** The deliverable ids the server checks for this task, as it labels them (cancelled rows left out). */
export function checkedIds(deliverables: Task['deliverables']): string[] {
  return checkedRows(deliverables).map(({ id }) => id);
}

function checkedRows(deliverables: Task['deliverables']) {
  return (deliverables ?? [])
    .map((d, i) => ({ d: (d && typeof d === 'object' ? d : {}) as Task['deliverables'][number], i }))
    .filter(({ d }) => d.status !== 'cancelled')
    .map(({ d, i }) => ({ id: typeof d.id === 'string' && ID.test(d.id) ? d.id : `#${i + 1}`, d }));
}

/** The same fingerprint the server returns (server/src/services/outputCheck.ts inputsFingerprint): FNV-1a, 32 bit. */
export function inputsFingerprint(deliverables: Task['deliverables']): string {
  const text = checkedRows(deliverables)
    .map(({ id, d }) => [id, d.status, d.file_path, d.format].map((v) => (typeof v === 'string' ? v : '')).join('\u0001')).join('\u0002');
  let hash = 0x811c9dc5;
  for (const byte of new TextEncoder().encode(text)) hash = Math.imul(hash ^ byte, 0x01000193) >>> 0;
  return hash.toString(16).padStart(8, '0');
}

/**
 * A result is shown only while it describes the task as the page has it saved: same status, same last save, and the
 * same deliverables with the same status, file link and format.
 */
export function matchesSaved(result: OutputCheckResult, task: Pick<Task, 'status' | 'deliverables' | 'updated_at'>): boolean {
  const ids = checkedIds(task.deliverables);
  // The last save must agree, including a date on one side only (removed or added by an edit outside the app).
  const saved = Date.parse(task.updated_at ?? '');
  const checked = Date.parse(result.updated_at ?? '');
  if (Number.isFinite(saved) !== Number.isFinite(checked) || (Number.isFinite(saved) && saved !== checked)) return false;
  // And so must what was checked: the same rows, each with the same status, file link and format.
  if (result.inputs !== undefined && result.inputs !== inputsFingerprint(task.deliverables)) return false;
  return result.status === task.status && result.deliverables.length === ids.length && result.deliverables.every((id, i) => id === ids[i]);
}

/** A format's everyday name: PDF, PowerPoint, Word, Excel; null for one the check does not know. */
export function formatName(format: string | null | undefined): string | null {
  switch ((format ?? '').toLowerCase()) {
    case 'pdf': return 'PDF';
    case 'pptx': return 'PowerPoint';
    case 'docx': return 'Word';
    case 'xlsx': return 'Excel';
    case 'md': return 'Markdown';
    case 'html': return 'HTML';
    case 'txt': return 'TXT';
    default: return null;
  }
}

/** One finding in plain words: the deliverable's id, and its format's everyday name when the check knows it. */
export function findingMessage(f: OutputFinding, latestLog: OutputCheckResult['latest_log'], t: Translate): string {
  switch (f.code) {
    case 'no_rows': return t('outputCheck.noRows');
    case 'no_run_log': return t('outputCheck.noRunLog');
    // With no date in the log's name it cannot tell, rather than the log being older.
    case 'log_before_feedback': return latestLog?.at === null ? t('outputCheck.logUndatedBeforeFeedback') : t('outputCheck.logBeforeFeedback');
    case 'open_change_requests': return t('outputCheck.openChangeRequests', { count: f.count });
    case 'unknown_change_requests': return t('outputCheck.unknownChangeRequests', { count: f.count });
    case 'not_complete': return t('outputCheck.notComplete', { id: f.deliverable });
    case 'no_file_path': return t('outputCheck.noFilePath', { id: f.deliverable });
    case 'link_unverified': return t('outputCheck.linkUnverified', { id: f.deliverable });
    case 'office_encrypted': return t('outputCheck.officeEncrypted', { id: f.deliverable });
    case 'pdf_damaged': return t('outputCheck.pdfDamaged', { id: f.deliverable });
    case 'unreadable': return t('outputCheck.unreadable', { id: f.deliverable });
    case 'format_unverified': return t('outputCheck.formatUnverified', { id: f.deliverable });
    default: {
      const id = f.deliverable;
      const format = formatName(f.format);
      if (f.code === 'file_missing') return format ? t('outputCheck.fileMissing', { id, format }) : t('outputCheck.fileMissingNoFormat', { id });
      if (f.code === 'file_empty') return format ? t('outputCheck.fileEmpty', { id, format }) : t('outputCheck.fileEmptyNoFormat', { id });
      return format ? t('outputCheck.wrongFormat', { id, format }) : t('outputCheck.wrongFormatNoFormat', { id });
    }
  }
}
