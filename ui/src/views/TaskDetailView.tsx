import { useLanguage } from '@/i18n/LanguageProvider';
import { rich } from '@/i18n/rich';
import TaskMeetingSources from '@/components/board/TaskMeetingSources';
import TaskMeetingAction from '@/components/board/TaskMeetingAction';
import ChangeRequests from '@/components/board/ChangeRequests';
import TaskWaiting from '@/components/board/TaskWaiting';
import NameCheck from '@/components/board/NameCheck';
import TaskOwnerNotice, { useTaskOwner } from '@/components/board/TaskOwnerNotice';
import { useDialogFocus } from '@/hooks/useDialogFocus';
import { sectionLabelStyle } from '@/components/task-form/styles';
import Input, { Select } from '@/components/common/Input';
import IconButton, { icons } from '@/components/common/IconButton';
import EmptyState from '@/components/common/EmptyState';
import TaskOutputCheck from '@/components/board/TaskOutputCheck';
import { showOutputCheck } from '@/utils/outputCheck';
import { Tabs } from '@/components/common/Tabs';
import { useNotify } from '@/hooks/useNotify';
import { useConfirm } from '@/components/common/ConfirmDialog';
import React, { useState, useEffect, useCallback, useReducer } from 'react';
import ReactDOM from 'react-dom';
import { useParams, useNavigate, useOutletContext, useSearchParams } from 'react-router-dom';
import { useApi } from '../hooks/useApi';
import { useDataVersion } from '../store';
import { Task, Stakeholder, OfficeCheck } from '../types';
import Badge from '../components/common/Badge';
import Button from '../components/common/Button';
import LoadingSpinner from '../components/common/LoadingSpinner';
import Notice from '../components/common/Notice';
import MarkdownView from '../components/common/MarkdownView';
import OfficeCheckBadge from '../components/common/OfficeCheckBadge';
import MarkdownEditor from '../components/common/MarkdownEditor';
import StakeholderPicker from '../components/task-form/StakeholderPicker';
import DeliverableList from '../components/task-form/DeliverableList';
import TeamReview from '../components/task-form/TeamReview';
import { useRecordLauncher } from '../components/recording/RecordLauncher';
import { useRecorder } from '../components/recording/RecordingProvider';
import { apiDelete, apiGet, errorMessage } from '../utils/api';
import { isMeetingPrepTask, recordPrefillFromTask } from '../utils/meetingParticipants';
import { formatDate, formatPriorityLabel, formatStatusLabel } from '../utils/format';
import { canSave, emptyDraft, hasEdits, isArchived, taskDraftReducer } from '../utils/taskDraft';
import RunInAssistant from '../components/assistant/RunInAssistant';
import TaskBackgroundRun from '../components/board/TaskBackgroundRun';
import { TaskRunProvider } from '../components/board/TaskRunContext';
import DeliverableStart from '../components/task-form/DeliverableStart';
import ShowInFolderButton from '../components/common/ShowInFolderButton';
import { folderFromServer } from '../utils/desktop';
import { useAssistant } from '../hooks/useAssistant';
import { useDeliverableProgress } from '../hooks/useDeliverableProgress';

/* ---- Tab type ------------------------------------------------------ */
type TaskTab = 'work' | 'files';

/* ---- Sidebar field ------------------------------------------------- */
function SidebarField({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="gtd-field" role="group" aria-label={label}>
      <span className="gtd-field__label">{label}</span>
      {children}
    </div>
  );
}

/* ---- Inline-editable text ----------------------------------------- */
// Edits go straight into the task draft, so the header's "Save changes" saves them
// with everything else. "Done" only switches back to the rendered view.
function MarkdownSection({ label, content, onChange, closeSignal, mentions, readOnly }: { label: string; content: string; onChange: (v: string) => void; closeSignal?: number; mentions?: boolean; readOnly?: boolean }) {
  const { t } = useLanguage();
  const [editing, setEditing] = useState(false);
  const [original, setOriginal] = useState(content);

  // The task was saved: show the rendered text again.
  useEffect(() => { setEditing(false); }, [closeSignal]);
  // Read-only now (archived or deleted elsewhere while open): show the text, which can still be copied, not an editor.
  const open = editing && !readOnly;

  return (
    <div style={{ marginBottom: 24 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8 }}>
        <h3 style={sectionLabelStyle}>
          {label}
        </h3>
        {open ? (
          <>
            <Button size="sm" variant="ghost" onClick={() => setEditing(false)}>{t('taskDetail.doneEditing')}</Button>
            <Button size="sm" variant="ghost"
              onClick={() => { onChange(original); setEditing(false); }}
            >
              {t('taskDetail.discardChanges')}
            </Button>
          </>
        ) : readOnly ? null : (
          <Button size="sm" variant="ghost" onClick={() => { setOriginal(content); setEditing(true); }} aria-label={t('taskDetail.edit', { toLowerCase: label.toLowerCase() })}>
            {t('routines.edit')}
          </Button>
        )}
      </div>
      {open ? (
        <MarkdownEditor value={content} onChange={onChange} rows={10} autoFocus mentions={mentions} placeholder={mentions ? t('taskDetail.typeToMentionAStakeholder') : undefined} />
      ) : (
        <MarkdownView content={content} />
      )}
    </div>
  );
}

/* ---- Assistant command field: what to paste into the workspace's assistant ---- */
function AssistantCommandField({ command }: { command: string }) {
  const { t } = useLanguage();
  const [copied, setCopied] = React.useState(false);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(command);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // clipboard unavailable
    }
  };

  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
      <code style={{
        flex: 1, fontSize: 'var(--text-xs)', fontFamily: 'var(--font-mono)',
        background: 'var(--color-bg)', border: '1px solid var(--color-border)',
        borderRadius: 'var(--radius-sm)', padding: '5px 8px',
        color: 'var(--color-text-secondary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
      }}>
        {command}
      </code>
      <button
        onClick={handleCopy}
        title={t('updateDetail.copyCommand')}
        style={{
          display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0,
          width: 28, height: 28, border: '1px solid var(--color-border)', borderRadius: 'var(--radius-sm)',
          background: copied ? 'var(--color-success-subtle)' : 'var(--color-surface)', cursor: 'pointer',
          color: copied ? 'var(--color-success)' : 'var(--color-text-muted)', transition: 'all 0.15s',
        }}
      >
        {copied ? (
          <svg width="13" height="13" viewBox="0 0 13 13" fill="none" aria-hidden="true">
            <path d="M2 7l3 3 6-6" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        ) : (
          <svg width="13" height="13" viewBox="0 0 13 13" fill="none" aria-hidden="true">
            <rect x="4" y="4" width="8" height="8" rx="1" stroke="currentColor" strokeWidth="1.2" />
            <path d="M3 9H2a1 1 0 0 1-1-1V2a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v1" stroke="currentColor" strokeWidth="1.2" />
          </svg>
        )}
      </button>
    </div>
  );
}

/* ---- Work tab ------------------------------------------------------ */
function nextDeliverableId(deliverables: Task['deliverables']): string {
  const nums = deliverables
    .map((d) => { const m = d.id?.match(/^DEL-(\d+)$/); return m ? parseInt(m[1], 10) : 0; })
    .filter((n) => n > 0);
  const next = nums.length > 0 ? Math.max(...nums) + 1 : 1;
  return `DEL-${String(next).padStart(2, '0')}`;
}

function WorkTab({ task, onFieldChange, savedCount, pinError, onPinned, dirty, onRequested, onRun, readOnly = false, archived = false }: { task: Task; onFieldChange: (field: string, value: unknown) => void; savedCount: number; pinError: string | null; onPinned: () => void; dirty: boolean; onRequested: () => void; onRun: () => void; readOnly?: boolean; archived?: boolean }) {
  const { t } = useLanguage();
  const assistant = useAssistant();
  const { data: allStakeholders } = useApi<Stakeholder[]>('/api/stakeholders');
  // For "Answer in an attached file" (not offered on an archived task, whose files are reached through its deliverables).
  const { data: taskFiles } = useApi<Array<{ name: string }>>(`/api/tasks/${encodeURIComponent(task.id)}/files`, [savedCount]);

  // Each deliverable's step, from the task's folder; not on an archived task.
  // Shown also while the task is paused for an assistant (#585 part 6): that is when the steps matter most.
  const progress = useDeliverableProgress(task, !archived);

  const saveField = (field: string) => (value: unknown) => onFieldChange(field, value);

  const updateDeliverable = (index: number, patch: Partial<Task['deliverables'][number]>) => {
    const updated = task.deliverables.map((d, i) => i === index ? { ...d, ...patch } : d);
    onFieldChange('deliverables', updated);
  };

  const removeDeliverable = (index: number) => {
    onFieldChange('deliverables', task.deliverables.filter((_, i) => i !== index));
  };

  const addDeliverable = () => {
    const newItem: Task['deliverables'][number] = {
      id: nextDeliverableId(task.deliverables),
      status: 'pending',
    };
    onFieldChange('deliverables', [...task.deliverables, newItem]);
  };

  const resolvedStakeholders = (task.stakeholders ?? [])
    .map((s) => (allStakeholders ?? []).find((p) => p.id === s.ref))
    .filter((p): p is Stakeholder => !!p);

  const reworkAsked = (task.change_requests ?? []).some((r) => r.status === 'open');

  const page = (
    <div className="gtd-detail">
      <div className="gtd-detail__main">
        <ChangeRequests task={task} dirty={dirty} onRequested={onRequested} paused={readOnly} />
        <TaskWaiting task={task} dirty={dirty} onChanged={onRequested} readOnly={readOnly} />
        {task.meeting_action && <TaskMeetingAction taskId={task.id} refreshKey={savedCount} />}
        <MarkdownSection label={t('newTaskModal.objective')} content={task.body ?? ''} onChange={saveField('body')} closeSignal={savedCount} mentions readOnly={readOnly} />
        {/\]\(\/meetings\//.test(task.body ?? '') && <TaskMeetingSources taskId={task.id} refreshKey={savedCount} pinError={pinError} onPinned={onPinned} />}
        <div style={{ marginBottom: 'var(--space-6)' }}>
          <DeliverableList
            items={task.deliverables}
            onChange={updateDeliverable}
            onRemove={removeDeliverable}
            onAdd={addDeliverable}
            readOnly={readOnly}
            files={readOnly ? undefined : (taskFiles ?? []).map((f) => f.name)}
            noFilesHint={t('taskDetail.addTheFileOnTheFilesTab')}
            renderActions={archived ? undefined : (item) => <>
              {/* Start the whole task from the row (#585 part 6); after Request changes, how to update it instead. */}
              <DeliverableStart id={item.id} status={item.status} reworkAsked={reworkAsked} />
              {!readOnly && <TeamReview taskId={task.id} item={item} dirty={dirty} />}
            </>}
            progress={archived ? undefined : progress}
          />
        </div>
        <NameCheck task={task} dirty={dirty} />
        {showOutputCheck(task, { dirty, readOnly }) && <TaskOutputCheck task={task} />}
      </div>

      <aside className="gtd-detail__aside" aria-label={t('newTaskModal.taskFields')}>
        <Select label={t('newTaskModal.status')} size="sm" value={task.status} onChange={(v) => onFieldChange('status', v)} disabled={readOnly}
          options={(['backlog', 'ready', 'in_progress', 'blocked', 'review', 'in_review', 'approved', 'done', 'archived'] as Task['status'][]).map((s) => ({ value: s, label: formatStatusLabel(s) }))} />
        <Select label={t('newTaskModal.priority')} size="sm" value={task.priority} onChange={(v) => onFieldChange('priority', v)} disabled={readOnly}
          options={(['critical', 'high', 'medium', 'low'] as Task['priority'][]).map((p) => ({ value: p, label: formatPriorityLabel(p) }))} />
        <Input label={t('newTaskModal.dueDate')} type="date" size="sm" disabled={readOnly} value={task.due_date ? task.due_date.slice(0, 10) : ''}
          onChange={(v) => onFieldChange('due_date', v || null)} />
        <SidebarField label={t('taskDetail.assistantCommand')}>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-2)' }}>
            {/* The request sent for the user, or copied to paste: the same text either way. Started only from the
                version on screen: unsaved edits are saved or discarded first, so the run never works from a version
                the user did not see, and the edits never overwrite what it does. */}
            {/* Run in the background (#585 part 5): the main way, with progress and Stop also while the task is paused for
                it. Running it yourself in a window stays, folded, for technical users. */}
            {!archived ? (
              <TaskBackgroundRun taskId={task.id} dirty={dirty}
                manual={<>
                  {!readOnly && <RunInAssistant request="task" id={task.id} seen={task.updated_at} revision={task.file_revision} onDone={onRun} size="sm" hint
                    disabledReason={dirty ? t('taskOwner.saveFirst') : undefined} />}
                  <AssistantCommandField command={assistant.request('task', task.id)} />
                </>} />
            ) : <AssistantCommandField command={assistant.request('task', task.id)} />}
          </div>
        </SidebarField>
        {readOnly ? (
          <SidebarField label={t('stakeholders')}>
            <div style={{ fontSize: 'var(--text-sm)' }}>{resolvedStakeholders.map((p) => p.name).join(', ') || '—'}</div>
          </SidebarField>
        ) : (
          <StakeholderPicker
            selected={resolvedStakeholders}
            onAdd={(s) => onFieldChange('stakeholders', [...(task.stakeholders ?? []), { ref: s.id, role: 'reviewer', key: false }])}
            onRemove={(id) => onFieldChange('stakeholders', (task.stakeholders ?? []).filter((x) => x.ref !== id))}
          />
        )}
      </aside>
    </div>
  );
  // One run state for the page (#585 part 6): the Assistant panel and the deliverable rows read and start through it.
  return archived ? page : <TaskRunProvider task={task} dirty={dirty} onChanged={onRun}>{page}</TaskRunProvider>;
}

/* ---- Context package tab ------------------------------------------ */
/* ---- Files tab ----------------------------------------------------- */
/** Open folder for the task's folder, which the server looks up when clicked: it moves to tasks/archive/ on archive. */
function TaskFolderButton({ taskId }: { taskId: string }) {
  return <ShowInFolderButton path={() => folderFromServer(`/api/tasks/${encodeURIComponent(taskId)}/folder`)} />;
}

/** `paused`: an assistant works on the task (#585), so files are shown but not added or removed. */
function FilesTab({ taskId, paused = false }: { taskId: string; paused?: boolean }) {
  const { t } = useLanguage();
  const confirm = useConfirm();
  const notify = useNotify();
  const { data: files, loading, error, refetch } = useApi<Array<{ name: string; size: number; modified: string; type: string; officeCheck?: OfficeCheck }>>(`/api/tasks/${taskId}/files`);
  const [uploading, setUploading] = useState(false);
  const inputRef = React.useRef<HTMLInputElement>(null);

  const handleUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setUploading(true);
    try {
      const form = new FormData();
      form.append('file', file);
      const res = await fetch(`/api/tasks/${taskId}/files`, { method: 'POST', body: form });
      if (!res.ok) throw new Error(await res.text());
      refetch();
    } catch (err) {
      notify.error(err, t('uploadFailedRetry'));
    } finally {
      setUploading(false);
      if (inputRef.current) inputRef.current.value = '';
    }
  };

  const handleDelete = async (name: string) => {
    if (!(await confirm({ title: t('taskDetail.removeFromThisTask', { name }), message: t('taskDetail.theFileIsDeletedFrom'), confirmLabel: t('removeFile'), tone: 'danger' }))) return;
    try {
      const res = await fetch(`/api/tasks/${taskId}/files/${encodeURIComponent(name)}`, { method: 'DELETE' });
      if (!res.ok) throw new Error(await res.text());
      refetch();
    } catch (err) {
      notify.error(err, t('removeFailedRetry'));
    }
  };

  if (loading) return <LoadingSpinner />;

  return (
    <div style={{ flex: 1, overflowY: 'auto' }}>
      <div style={{ display: 'flex', justifyContent: 'flex-end', marginBottom: 12 }}>
        <input ref={inputRef} type="file" style={{ display: 'none' }} onChange={handleUpload} />
        <div style={{ display: 'flex', gap: 8 }}>
          <TaskFolderButton taskId={taskId} />
          <Button size="sm" variant="secondary" loading={uploading} disabled={paused} onClick={() => inputRef.current?.click()}>
            {t('attachFile')}
          </Button>
        </div>
      </div>
      {paused && <p style={{ margin: '0 0 var(--space-3)', fontSize: 'var(--text-xs)', color: 'var(--color-text-muted)', textAlign: 'right' }}>{t('taskOwner.filesPaused')}</p>}
      {/* A failed load is not an empty folder: say so, and keep a list already shown rather than blank it. */}
      {error && (
        <div style={{ marginBottom: 'var(--space-3)' }}>
          <Notice tone="critical" title={t('attachedFilesLoadError')}
            action={<Button size="sm" variant="secondary" onClick={refetch}>{t('retry')}</Button>}>
            {t('checkConnectionRetry')}
          </Notice>
        </div>
      )}
      {(!files || files.length === 0) ? (
        !error && <div style={{ color: 'var(--color-text-muted)', fontSize: 'var(--text-sm)', padding: 4 }}>{t('noFilesAttached')}</div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          {files.map((f) => (
            <div key={f.name} style={{
              display: 'flex', alignItems: 'center', gap: 12,
              padding: '10px 14px',
              background: 'var(--color-surface)',
              border: '1px solid var(--color-border)',
              borderRadius: 'var(--radius-md)',
            }}>
              <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true" style={{ color: 'var(--color-text-muted)', flexShrink: 0 }}>
                <path d="M9 1.5H4a1 1 0 0 0-1 1v11a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1V5.5L9 1.5Z" stroke="currentColor" strokeWidth="1.2" />
                <path d="M9 1.5V5.5h4" stroke="currentColor" strokeWidth="1.2" />
              </svg>
              <span style={{ flex: 1, fontSize: 'var(--text-sm)', fontFamily: 'var(--font-mono)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{f.name}</span>
              <OfficeCheckBadge check={f.officeCheck} />
              <span style={{ fontSize: 'var(--text-xs)', color: 'var(--color-text-muted)', flexShrink: 0 }}>
                {(f.size / 1024).toFixed(1)} KB
              </span>
              <span style={{ fontSize: 'var(--text-xs)', color: 'var(--color-text-muted)', flexShrink: 0 }}>
                {formatDate(f.modified)}
              </span>
              <Badge size="sm">{f.type}</Badge>
              <IconButton onClick={() => handleDelete(f.name)} label={t('removeNamedFile', { name: f.name })} icon={icons.close} tone="danger" disabled={paused} />
            </div>
          ))}
        </div>
      )}
    </div>
  );
}



/* ---- Main view ----------------------------------------------------- */
/**
 * One view per task: following a link or a search result to another task starts that task fresh, so it never shows,
 * or saves, the previous task's draft, tab or open editors. The dialog's focus handling lives here, outside the key,
 * so closing still returns focus to what opened the first task.
 */
export default function TaskDetailRoute() {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const close = useCallback(() => navigate('/board'), [navigate]);
  const panelRef = useDialogFocus(true, close, true);
  // The panel of the new task replaces the old one: focus moves into it, as when the dialog first opened.
  useEffect(() => {
    const panel = panelRef.current;
    if (panel && !panel.contains(document.activeElement)) panel.focus();
  }, [id, panelRef]);
  return <TaskDetailView key={id} id={id} close={close} panelRef={panelRef} />;
}

function TaskDetailView({ id, close, panelRef }: { id: string | undefined; close: () => void; panelRef: React.RefObject<HTMLDivElement> }) {
  const { t } = useLanguage();
  const confirm = useConfirm();
  const notify = useNotify();
  const navigate = useNavigate();
  const { refetchTasks } = useOutletContext<{ refetchTasks: () => void }>();
  const [tab, setTab] = useState<TaskTab>('work');
  // A link to the task's files (`?tab=files`, from a chip for one of its attachments) opens that tab, then leaves the
  // address as the task's own, so a later link to the same files opens them again.
  const [params, setParams] = useSearchParams();
  const wantedTab = params.get('tab');
  useEffect(() => {
    if (!wantedTab) return;
    if (wantedTab === 'files' || wantedTab === 'work') setTab(wantedTab);
    setParams((p) => { p.delete('tab'); return p; }, { replace: true });
  }, [wantedTab, setParams]);
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [savedCount, setSavedCount] = useState(0);
  // The task saved, but its meetings could not be pinned: the meeting sources say so and offer a refresh.
  const [pinError, setPinError] = useState<string | null>(null);
  // The task changed since editing began, so the save was refused: the draft stays until the user loads the latest.
  const [conflict, setConflict] = useState(false);

  // Re-read the task when it changes on disk (agent updating status, deliverables)
  const tasksVersion = useDataVersion('tasks');
  const { data: task, loading, error, refetch } = useApi<Task>(`/api/tasks/${id}`, [id, tasksVersion]);
  // An assistant asked from the dashboard to work on this task (#585): the page takes no edits until the user resumes.
  const owner = useTaskOwner(id, tasksVersion);
  const refetchOwner = owner.refetch;
  // The draft, the version it started from and the newest copy read: see utils/taskDraft. A background refresh never
  // overwrites what the user is typing, and Save shows only for edits made since the draft's own version.
  const [draftState, dispatch] = useReducer(taskDraftReducer, emptyDraft);
  const localTask = draftState.draft;

  useEffect(() => {
    if (task) dispatch({ type: 'refresh', task });
  }, [task]);

  // A refresh failed: when the task is gone (deleted elsewhere), say so rather than keep a draft that cannot be saved.
  useEffect(() => {
    if (!error || !id) return;
    let cancelled = false;
    fetch(`/api/tasks/${encodeURIComponent(id)}`, { headers: { Accept: 'application/json' } })
      .then((res) => { if (!cancelled && res.status === 404) dispatch({ type: 'gone' }); })
      .catch(() => { /* offline: the next refresh tries again */ });
    return () => { cancelled = true; };
  }, [error, id]);

  const { openRecordDialogFor } = useRecordLauncher();
  const recorder = useRecorder();
  // Loaded with the page, so the button never opens the dialog late, or without the people it should name. The version
  // in the address sets `loading` during a refresh, so the button waits for the current list.
  const stakeholdersVersion = useDataVersion('stakeholders');
  const { data: people, loading: peopleLoading, error: peopleError } = useApi<Stakeholder[]>(`/api/stakeholders?v=${stakeholdersVersion}`);

  // An archived or deleted task takes no edits: nothing on it can be saved.
  const handleFieldChange = useCallback((field: string, value: unknown) => dispatch({ type: 'edit', field, value }), []);

  const handleSave = useCallback(async () => {
    if (!localTask || !id) return;
    const sent = localTask;
    setSaving(true);
    // What the server shows from here on is newer than this save, even if the response arrives after it.
    dispatch({ type: 'saving' });
    try {
      // The version editing started from: a save from an older one is refused rather than undoing what changed meanwhile.
      const res = await fetch(`/api/tasks/${encodeURIComponent(id)}`, {
        method: 'PUT', headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        // And the file as it was read: an assistant may have changed it without a newer timestamp (#585).
        body: JSON.stringify({ ...sent, expected_updated_at: sent.updated_at, ...(sent.file_revision ? { expected_revision: sent.file_revision } : {}) }),
      });
      if (res.status === 409) {
        // A busy task (saved elsewhere at this moment) is not a newer version: keep the draft and say to try again.
        const body = await res.json().catch(() => null) as { details?: { code?: string } } | null;
        if (body?.details?.code === 'task_busy') { notify.error(new Error(t('taskDetail.busyTryAgain')), t('taskDetail.couldNotSave')); return; }
        // Not a newer version either: an assistant now works on the task. The page pauses and keeps the draft.
        if (body?.details?.code === 'task_owned') { refetchOwner(); return; }
        setConflict(true);
        return;
      }
      if (res.status === 404) { dispatch({ type: 'gone' }); return; }
      if (!res.ok) throw new Error(errorMessage(await res.json().catch(() => null), t('taskDetail.couldNotSave')));
      const saved = await res.json() as Task & { meeting_sources_error?: string };
      setPinError(saved?.meeting_sources_error ?? null);
      setConflict(false);
      // The saved version is the new start at once, before the refresh: edits made while saving keep going from it,
      // so the next save never claims the old version and is never refused for it.
      dispatch({ type: 'saved', sent, updatedAt: saved.updated_at, revision: saved.file_revision });
      setSavedCount((n) => n + 1);
      refetch();
      refetchTasks();
    } catch (err) {
      notify.error(err, t('taskDetail.couldNotSave'));
    } finally {
      setSaving(false);
    }
  }, [localTask, id, refetch, refetchTasks, refetchOwner, notify, t]);

  /** Drops the draft and shows the task as it is now: read fresh, never from an older copy. */
  const loadLatest = useCallback(async () => {
    if (!id) return;
    try {
      const fresh = await apiGet<Task>(`/api/tasks/${encodeURIComponent(id)}`);
      dispatch({ type: 'reset', task: fresh });
      setConflict(false);
      refetch();
    } catch (err) {
      notify.error(err, t('checkConnectionRetry'));
    }
  }, [id, refetch, notify, t]);

  const handleDelete = useCallback(async () => {
    if (!id || !localTask) return;
    if (!(await confirm({ title: t('context.delete2', { title: localTask.title }), message: t('taskDetail.theTaskAndItsFiles'), confirmLabel: t('taskDetail.deleteTask'), tone: 'danger' }))) return;
    setDeleting(true);
    try {
      await apiDelete(`/api/tasks/${id}`);
      // Gone on purpose: the draft goes with it, and the 404 that follows is not news.
      dispatch({ type: 'deleted' });
      refetchTasks();
      navigate('/board');
    } catch {
      setDeleting(false);
    }
  }, [id, localTask, navigate, refetchTasks, t]);

  // Unsaved edits and whether they can be saved are separate: a task archived or deleted elsewhere keeps its edits.
  const isDirty = hasEdits(draftState);
  const gone = draftState.gone;
  // An archived task lives in tasks/archive/: shown read-only, and its files are reached through its deliverables.
  const archived = isArchived(draftState);
  const readOnly = archived || gone;
  // Paused while an assistant works on the task, or while that is not known: shown, never edited or saved.
  const locked = readOnly || owner.paused;
  const tabs: { key: TaskTab; label: string }[] = [
    { key: 'work', label: t('groupWork') },
    ...(readOnly ? [] : [{ key: 'files' as TaskTab, label: t('newTaskModal.files') }]),
  ];

  const frame = (body: React.ReactNode, label = t('taskDetail.taskDetails')) => ReactDOM.createPortal(
    <div className="gtd-modal" role="dialog" aria-modal="true" aria-label={label}>
      <div className="gtd-modal__scrim" aria-hidden="true" onClick={close} />
      <div ref={panelRef} tabIndex={-1} className="gtd-modal__panel gtd-modal__panel--detail">{body}</div>
    </div>,
    document.body
  );

  if (loading) return frame(<LoadingSpinner text={t('taskDetail.loadingTask')} />);

  // Deleted elsewhere with nothing unsaved: the same message as a task that was never found.
  if (!localTask || (gone && !isDirty)) return frame(
    <div style={{ padding: 'var(--space-6)' }}>
      <EmptyState title={t('taskDetail.taskNotFound')} description={t('taskDetail.itMayHaveBeenDeleted')}
        action={{ label: t('taskDetail.backToTheBoard'), onClick: close }} />
    </div>
  );

  return frame(
    <>
      {/* Header */}
      <div className="gtd-modal__header" style={{ flexDirection: 'column', alignItems: 'stretch', gap: 'var(--space-2)' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 'var(--space-2)' }}>
          <span className="mono" style={{ fontSize: 'var(--text-xs)', color: 'var(--color-text-muted)', background: 'var(--color-bg)', border: '1px solid var(--color-border)', borderRadius: 'var(--radius-sm)', padding: '1px 6px', flexShrink: 0 }}>
            {localTask.id}
          </span>
          <span style={{ flex: 1 }} />
          {isMeetingPrepTask(localTask) && (
            <Button
              variant="secondary" size="sm" disabled={recorder.active || !people || peopleLoading || !!peopleError}
              title={recorder.active ? t('taskDetail.aRecordingIsRunning') : peopleError ? t('taskDetail.couldNotLoadTheStakeholders') : undefined}
              onClick={() => { if (people) openRecordDialogFor(recordPrefillFromTask(localTask, people)); }}
            >
              {t('taskDetail.recordThisMeeting')}
            </Button>
          )}
          {isDirty && canSave(draftState) && !owner.paused && <Button variant="primary" size="sm" loading={saving} onClick={handleSave}>{t('orgChartDialogs.saveChanges')}</Button>}
          {!locked && <IconButton label={t('taskDetail.deleteTask')} icon={icons.trash} tone="danger" outline onClick={handleDelete} disabled={deleting} />}
          <IconButton label={t('taskDetail.closeTask')} icon={icons.close} onClick={close} />
        </div>
        <input
          type="text"
          aria-label={t('newTaskModal.taskTitle')}
          className="gtd-title-input"
          readOnly={locked}
          value={localTask.title}
          onChange={(e) => handleFieldChange('title', e.target.value)}
        />
        <div style={{ display: 'flex', alignItems: 'center', gap: 'var(--space-2)', flexWrap: 'wrap' }}>
          <Badge variant={`priority-${localTask.priority}` as 'priority-critical'} size="md">
            {formatPriorityLabel(localTask.priority)}
          </Badge>
          <Badge variant={`status-${localTask.status}` as 'status-done'} size="md">
            {formatStatusLabel(localTask.status)}
          </Badge>
          {localTask.due_date && (
            <span style={{ fontSize: 'var(--text-sm)', color: 'var(--color-text-muted)' }}>{rich(t, 'attentionQueue.due', { due_date: formatDate(localTask.due_date) })}</span>
          )}
        </div>
      </div>

      <Tabs label={t('taskDetail.taskSections')} value={tab} onChange={setTab} idPrefix="task" items={tabs.map((t) => ({ id: t.key, label: t.label }))}
        style={{ padding: '0 var(--space-5)', flexShrink: 0 }} />

      <div id="task-panel" role="tabpanel" aria-labelledby={`task-tab-${tab}`}
        style={{ flex: 1, overflow: 'hidden', display: 'flex', flexDirection: 'column', padding: 'var(--space-5)' }}>
        {archived && (
          <div style={{ marginBottom: 'var(--space-4)' }}>
            <Notice tone="info" action={id ? <TaskFolderButton taskId={id} /> : undefined}>{t('taskDetail.archivedReadOnly')}</Notice>
          </div>
        )}
        {id && !readOnly && <TaskOwnerNotice taskId={id} owner={owner.state} failed={owner.failed} dirty={isDirty}
          onChanged={() => { refetchOwner(); refetch(); refetchTasks(); }} />}
        {readOnly && isDirty && (
          <div style={{ marginBottom: 'var(--space-4)' }}>
            <Notice tone="critical" title={t('taskDetail.unsavedEditsTitle')}>
              {t(gone ? 'taskDetail.unsavedEditsDeleted' : 'taskDetail.unsavedEditsArchived')}
            </Notice>
          </div>
        )}
        {conflict && (
          <div style={{ marginBottom: 'var(--space-4)' }}>
            <Notice tone="critical" title={t('taskDetail.changedElsewhereTitle')}
              action={<Button size="sm" variant="secondary" onClick={() => void loadLatest()}>{t('taskDetail.loadLatest')}</Button>}>
              {t('taskDetail.changedElsewhereBody')}
            </Notice>
          </div>
        )}
        {(tab === 'work' || readOnly) && <WorkTab task={localTask} onFieldChange={handleFieldChange} savedCount={savedCount} pinError={pinError} onPinned={() => setPinError(null)} dirty={isDirty} onRequested={() => { refetch(); refetchTasks(); }} onRun={() => { refetchOwner(); refetch(); refetchTasks(); }} readOnly={locked} archived={readOnly} />}
        {tab === 'files' && !readOnly && id && <FilesTab taskId={id} paused={owner.paused} />}
      </div>
    </>,
    localTask.title
  );
}
