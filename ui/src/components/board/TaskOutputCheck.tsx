import React from 'react';
import { useLanguage } from '@/i18n/LanguageProvider';
import Button from '@/components/common/Button';
import { sectionLabelStyle } from '@/components/task-form/styles';
import { useApi } from '@/hooks/useApi';
import { useAppState, useDataVersion } from '@/store';
import { formatRelativeTime } from '@/utils/format';
import { findingMessage, matchesSaved, type OutputCheckResult } from '@/utils/outputCheck';
import type { Task } from '@/types';

/**
 * Files check (#585, part 4): when a task is in review, a basic look at its saved files and run log, whichever way the
 * work was run (dashboard, terminal, editor or another assistant). Read-only and advisory: it never changes the task
 * and never blocks a status. The parent shows it only for a saved, editable task in review (see showOutputCheck).
 */
export default function TaskOutputCheck({ task }: { task: Task }) {
  const { t } = useLanguage();
  const workspace = useAppState().workspace?.path;
  const tasksVersion = useDataVersion('tasks');
  const [again, setAgain] = React.useState(0);
  // A new address for each check (task changed on disk, saved again, Check again), so an earlier answer is never shown
  // while the next one is read.
  const round = `${tasksVersion}-${again}-${encodeURIComponent(task.updated_at ?? '')}`;
  const { data, loading, error } = useApi<OutputCheckResult>(`/api/tasks/${encodeURIComponent(task.id)}/output-check?round=${round}`, [], workspace);
  // A result for another save of the task is not shown: it may describe other files.
  const result = data && matchesSaved(data, task) ? data : null;
  const stale = !!data && !result;
  const headingId = `output-check-${task.id}`;

  const lines = result ? result.findings.map((f) => findingMessage(f, result.latest_log, t)) : [];
  const log = result?.latest_log;

  return (
    <section aria-labelledby={headingId} style={{ marginBottom: 'var(--space-6)' }}>
      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 'var(--space-2)', marginBottom: 'var(--space-1)' }}>
        <h3 id={headingId} style={{ ...sectionLabelStyle, margin: 0, flex: 1, minWidth: 0 }}>{t('outputCheck.title')}</h3>
        <Button size="sm" variant="secondary" loading={loading} onClick={() => setAgain((n) => n + 1)}>{t('outputCheck.checkAgain')}</Button>
      </div>
      <p style={{ margin: '0 0 var(--space-2)', fontSize: 'var(--text-xs)', color: 'var(--color-text-muted)' }}>{t('outputCheck.intro')}</p>
      <div aria-live="polite" style={{ border: '1px solid var(--color-border)', borderRadius: 'var(--radius-md)', padding: 'var(--space-3)', fontSize: 'var(--text-sm)', overflowWrap: 'anywhere' }}>
        {error && !loading ? (
          <span style={{ color: 'var(--color-text-secondary)' }}>{t('outputCheck.couldNotCheck')}</span>
        ) : stale && !loading ? (
          <span style={{ color: 'var(--color-text-secondary)' }}>{t('outputCheck.taskChanged')}</span>
        ) : !result ? (
          <span style={{ color: 'var(--color-text-muted)' }}>{t('outputCheck.checking')}</span>
        ) : (
          <>
            {lines.length === 0 ? (
              <div>{t('outputCheck.allLookRight')}</div>
            ) : (
              <ul style={{ margin: 0, paddingLeft: 'var(--space-5)', display: 'grid', gap: 'var(--space-1)' }}>
                {lines.map((line, i) => <li key={i}>{line}</li>)}
              </ul>
            )}
            {log && (
              <div style={{ marginTop: 'var(--space-2)', fontSize: 'var(--text-xs)', color: 'var(--color-text-muted)' }}>
                {log.at ? t('outputCheck.latestLog', { when: formatRelativeTime(log.at) }) : t('outputCheck.latestLogUndated')}
              </div>
            )}
          </>
        )}
      </div>
    </section>
  );
}
