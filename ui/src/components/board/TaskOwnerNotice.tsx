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
  | { state: 'owned'; owner: { owner_id: string; kind: 'terminal' | 'editor' | 'background'; tool: AiToolId; started_at: string; run_id?: string } }
  | { state: 'unreadable'; file: string };

/**
 * Whether an assistant was asked to work on the task from the dashboard. `paused` while it was, while the record cannot
 * be read, and while that is not known yet (loading, or the check failed): the task page takes no edits then.
 */
export function useTaskOwner(id: string | undefined, version: number) {
  const { data, error, refetch } = useApi<TaskOwnerState>(`/api/tasks/${encodeURIComponent(id ?? '')}/owner`, [id, version]);
  // A failed check is never taken as free, even after an earlier answer said so: the task may have been started since.
  // It stays failed through a retry (which clears the error while it runs) until a new answer arrives.
  const [failed, setFailed] = React.useState(false);
  // Any failure counts, also one with an empty message (an HTTP error with no body).
  React.useEffect(() => { if (error !== null) setFailed(true); }, [error]);
  React.useEffect(() => { setFailed(false); }, [data]);
  const state: TaskOwnerState | null = data;
  const unsure = failed || error !== null;
  return { state, failed: unsure, paused: state?.state !== 'free' || unsure, refetch };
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
      try {
        await apiPost(`/api/tasks/${encodeURIComponent(taskId)}/owner/release`, { owner_id: ownerId });
      } catch (err) {
        // A background run that was interrupted (#585 part 5): resumed only as a recovery the user confirms.
        if ((err as { code?: string }).code !== 'task_run_interrupted') throw err;
        const recover = await confirm({
          title: t('taskOwner.recoverTitle'),
          message: t('taskOwner.recoverBody'),
          confirmLabel: t('taskOwner.recover'),
          cancelLabel: t('taskOwner.keepPaused'),
        });
        if (recover) await apiPost(`/api/tasks/${encodeURIComponent(taskId)}/owner/release`, { owner_id: ownerId, recover: true });
      }
    } catch (err) {
      notify.error(err, t('taskOwner.couldNotResume'));
    } finally {
      setReleasing(false);
      onChanged();
    }
  };

  let notice: React.ReactNode = null;
  if (failed) {
    // Not known (the check failed, or an earlier answer could not be confirmed again): retry from here.
    notice = (
      <Notice tone="warning" title={t('taskOwner.uncheckedTitle')}
        action={<Button size="sm" variant="secondary" onClick={onChanged}>{t('taskOwner.checkAgain')}</Button>}>
        {t('taskOwner.unchecked')}
      </Notice>
    );
  } else if (owner?.state === 'owned') {
    const { owner: o } = owner;
    const time = startedAt(o.started_at);
    notice = (
      <Notice tone="warning" title={t('taskOwner.title')}
        action={<Button size="sm" variant="secondary" loading={releasing} onClick={() => void resume(o.owner_id)}>{t('taskOwner.resume')}</Button>}>
        {o.kind === 'background'
          ? t('taskOwner.bodyBackground', { time, label: ASSISTANT_LABELS[o.tool] ?? o.tool })
          : o.kind === 'editor'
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
  }
  if (!notice) return null;
  return (
    <div style={{ marginBottom: 'var(--space-4)', display: 'flex', flexDirection: 'column', gap: 'var(--space-2)' }}>
      {notice}
      {dirty && <Notice tone="critical" title={t('taskDetail.unsavedEditsTitle')}>{t('taskOwner.unsavedEdits')}</Notice>}
    </div>
  );
}
