import { useLanguage } from '@/i18n/LanguageProvider';
import React from 'react';
import Button from '@/components/common/Button';
import Notice from '@/components/common/Notice';
import { useConfirm } from '@/components/common/ConfirmDialog';
import { useNotify } from '@/hooks/useNotify';
import { useApi } from '@/hooks/useApi';
import { apiPost } from '@/utils/api';
import { currentLocale } from '@/i18n/current';
import { ASSISTANT_LABELS } from '@/utils/assistant';
import type { AiToolId } from '@/utils/setup';

/** The task's owner record as the server reads it (GET /api/tasks/:id/owner, #585). */
export type TaskOwnerState =
  | { state: 'free' }
  | { state: 'owned'; owner: { owner_id: string; kind: 'terminal' | 'editor'; tool: AiToolId; started_at: string } }
  | { state: 'unreadable'; file: string };

/**
 * Whether an assistant was asked to work on the task from the dashboard. `paused` while it was, while the record cannot
 * be read, and while that is not known yet (loading, or the check failed): the task page takes no edits then.
 */
export function useTaskOwner(id: string | undefined, version: number) {
  const { data, error, refetch } = useApi<TaskOwnerState>(`/api/tasks/${encodeURIComponent(id ?? '')}/owner`, [id, version]);
  const state: TaskOwnerState | null = data;
  // A failed check is never taken as free, even after an earlier answer said so: the task may have been started since.
  return { state, failed: !!error, paused: state?.state !== 'free' || !!error, refetch };
}

/** When the run was started, as a day and a time in the interface language. */
function startedAt(iso: string): string {
  try {
    return new Intl.DateTimeFormat(currentLocale(), { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }).format(new Date(iso));
  } catch {
    return iso;
  }
}

/**
 * Says on the task page that an assistant was asked to work on the task, so changes are paused, and offers to resume
 * editing once the user has checked it finished. The app cannot see when a terminal window ends, so it never resumes
 * by itself; resuming does not stop the assistant.
 */
export default function TaskOwnerNotice({ taskId, owner, failed, dirty, onChanged }: {
  taskId: string;
  owner: TaskOwnerState | null;
  failed: boolean;
  /** Unsaved edits on the page, which cannot be saved while paused. */
  dirty: boolean;
  /** After a resume (or a refused one): read the task and its owner again. */
  onChanged: () => void;
}) {
  const { t } = useLanguage();
  const confirm = useConfirm();
  const notify = useNotify();
  const [releasing, setReleasing] = React.useState(false);

  const resume = async (ownerId: string) => {
    const ok = await confirm({
      title: t('taskOwner.resumeTitle'),
      message: t('taskOwner.resumeBody'),
      confirmLabel: t('taskOwner.resume'),
      cancelLabel: t('taskOwner.keepPaused'),
    });
    if (!ok) return;
    setReleasing(true);
    try {
      await apiPost(`/api/tasks/${encodeURIComponent(taskId)}/owner/release`, { owner_id: ownerId });
    } catch (err) {
      notify.error(err, t('taskOwner.couldNotResume'));
    } finally {
      setReleasing(false);
      onChanged();
    }
  };

  let notice: React.ReactNode = null;
  if (owner?.state === 'owned') {
    const { owner: o } = owner;
    const time = startedAt(o.started_at);
    notice = (
      <Notice tone="warning" title={t('taskOwner.title')}
        action={<Button size="sm" variant="secondary" loading={releasing} onClick={() => void resume(o.owner_id)}>{t('taskOwner.resume')}</Button>}>
        {o.kind === 'editor'
          ? t('taskOwner.bodyEditor', { time, label: ASSISTANT_LABELS[o.tool] ?? o.tool })
          : t('taskOwner.bodyTerminal', { time, label: ASSISTANT_LABELS[o.tool] ?? o.tool })}
      </Notice>
    );
  } else if (owner?.state === 'unreadable') {
    notice = (
      <Notice tone="critical" title={t('taskOwner.uncheckedTitle')}>
        {t('taskOwner.unreadable')} <span className="mono" style={{ overflowWrap: 'anywhere' }}>{owner.file}</span>
      </Notice>
    );
  } else if (failed) {
    // Not known (the check failed, or an earlier "free" could not be confirmed again).
    notice = (
      <Notice tone="warning" title={t('taskOwner.uncheckedTitle')}
        action={<Button size="sm" variant="secondary" onClick={onChanged}>{t('taskOwner.checkAgain')}</Button>}>
        {t('taskOwner.unchecked')}
      </Notice>
    );
  }
  if (!notice) return null;
  return (
    <div style={{ marginBottom: 'var(--space-4)', display: 'flex', flexDirection: 'column', gap: 'var(--space-2)' }}>
      {notice}
      {dirty && <Notice tone="critical" title={t('taskDetail.unsavedEditsTitle')}>{t('taskOwner.unsavedEdits')}</Notice>}
    </div>
  );
}
