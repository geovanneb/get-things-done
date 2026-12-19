import { useLanguage } from '@/i18n/LanguageProvider';
import Button from '@/components/common/Button';
import { useTaskRun } from '@/components/board/TaskRunContext';
import { unfinished } from '@/utils/taskRun';
import { formatRelativeTime } from '@/utils/format';

/**
 * A deliverable row's way to get it made (#585 part 6). The run is always for the whole task (the command takes a
 * task), so the button says "Start task" and the confirmation lists every deliverable it makes. Offered only when the
 * task can start in the background now. After Request changes, the complete row offers the update when the task can
 * be updated in the background (one deliverable, one open request, #585 rework runs), and otherwise says where to see
 * why and how to update it yourself. Nothing here starts by itself.
 */
export default function DeliverableStart({ id, status, reworkAsked }: {
  /** The row's deliverable id. */
  id?: string;
  /** The row's own status. */
  status?: string;
  /** The task has an open change request. */
  reworkAsked: boolean;
}) {
  const { t } = useLanguage();
  const run = useTaskRun();
  if (!run) return null;
  const label = run.runner?.label ?? 'Claude Code';
  // During a run in this dashboard: when a confirmed save of this row's own file was last seen (#585 part 6b).
  const current = run.state?.run;
  const seen = id && current?.local ? current.saved?.find((s) => s.deliverable_id === id) : undefined;
  if (seen) {
    return <p style={{ margin: 0, fontSize: 'var(--text-xs)', color: 'var(--color-text-muted)', overflowWrap: 'anywhere' }}>{t('taskStart.fileSeen', { time: formatRelativeTime(seen.observed_at) })}</p>;
  }
  if (reworkAsked && status === 'complete') {
    const state = run.state;
    // Not read yet, already going, or waiting in line: it starts (or started) by itself, so nothing is offered here.
    if (!state || unfinished(state.run) || (!!run.mine && run.mine.state !== 'not_started')) return null;
    if (state.eligible.ok && state.eligible.kind === 'rework') {
      // Offered when it can start now; otherwise (unsaved edits, the runner) the Assistant panel says why.
      if (!run.canStart && !run.launching) return null;
      return (
        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 'var(--space-2)' }}>
          <Button size="sm" variant="secondary" loading={run.launching} onClick={() => void run.startTask()}>{t('taskRun.update')}</Button>
          <span style={{ fontSize: 'var(--text-xs)', color: 'var(--color-text-muted)', overflowWrap: 'anywhere' }}>{t('taskStart.rowUpdateHint')}</span>
        </div>
      );
    }
    return <p style={{ margin: 0, fontSize: 'var(--text-xs)', color: 'var(--color-text-muted)', overflowWrap: 'anywhere' }}>{t('taskStart.reworkManual', { label })}</p>;
  }
  if (status !== 'pending' || !run.canStart || run.state?.eligible.kind === 'rework') return null;
  return (
    <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 'var(--space-2)' }}>
      <Button size="sm" variant="secondary" loading={run.launching} onClick={() => void run.startTask()}>{t('taskStart.rowStart')}</Button>
      <span style={{ fontSize: 'var(--text-xs)', color: 'var(--color-text-muted)', overflowWrap: 'anywhere' }}>{t('taskStart.rowHint')}</span>
    </div>
  );
}
