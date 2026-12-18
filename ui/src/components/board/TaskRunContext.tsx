import { useLanguage } from '@/i18n/LanguageProvider';
import React from 'react';
import { useApi } from '@/hooks/useApi';
import { useAppState } from '@/store';
import { useNotify } from '@/hooks/useNotify';
import { useConfirm } from '@/components/common/ConfirmDialog';
import { apiGet, apiPost } from '@/utils/api';
import type { OutputTemplate, RunnerStatus, Task } from '@/types';
import type { TaskRunState } from '@/utils/taskRun';
import { unfinished } from '@/utils/taskRun';
import type { QueueEntry, TaskQueueView } from '@/utils/taskQueue';
import { RunPoller } from '@/utils/runPoller';
import { startOrQueue, type StartFrom } from '@/utils/taskStart';

/**
 * A task's background run as the whole task page sees it (#585 part 6): one read loop (see RunPoller) shared by the
 * Assistant panel and the deliverable rows, and one way to start the task from any of them.
 *
 * Starting: every Start button goes through `startTask`, which holds one launch at a time for the page from the click
 * to the first read after it. It freezes the workspace, the task version and the account shown, asks for confirmation
 * (the whole task, its deliverables, the account, and that it waits in line when another run is going), cancels the
 * confirmation if any of those change while it is open, and starts or queues with exactly the frozen values.
 */

interface Snapshot { run: TaskRunState; line: TaskQueueView | null }

export interface TaskRunContextValue {
  state: TaskRunState | null;
  line: TaskQueueView | null;
  /** This task in the line, if it is there. */
  mine: QueueEntry | null;
  /** The last read failed; `gaveUp`: it stopped retrying (Check again resumes). */
  failed: boolean;
  gaveUp: boolean;
  runner: RunnerStatus | null;
  /** A start is being confirmed or checked on this page: every Start button waits. */
  launching: boolean;
  /** Whether a Start button may be offered now (the server still decides). */
  canStart: boolean;
  refresh: () => void;
  setLine: (line: TaskQueueView) => void;
  startTask: () => Promise<void>;
}

const Ctx = React.createContext<TaskRunContextValue | null>(null);

export function useTaskRun(): TaskRunContextValue | null {
  return React.useContext(Ctx);
}

export function TaskRunProvider({ task, dirty, onChanged, children }: {
  task: Pick<Task, 'id' | 'title' | 'deliverables' | 'updated_at' | 'file_revision'>;
  dirty: boolean;
  /** A run started, stopped or ended: read the task and its owner again. */
  onChanged: () => void;
  children: React.ReactNode;
}) {
  const { t } = useLanguage();
  const notify = useNotify();
  const confirm = useConfirm();
  const workspace = useAppState().workspace?.path ?? undefined;
  const { data: runner } = useApi<RunnerStatus>('/api/runner');
  const { data: templates } = useApi<OutputTemplate[]>('/api/outputs/templates');
  const [snap, setSnap] = React.useState<Snapshot | null>(null);
  const [failed, setFailed] = React.useState(false);
  const [gaveUp, setGaveUp] = React.useState(false);
  const [launching, setLaunching] = React.useState(false);
  const launchingRef = React.useRef(false);
  const releaseAfterRead = React.useRef(false);
  const changed = React.useRef(onChanged);
  changed.current = onChanged;
  const poller = React.useRef<RunPoller<Snapshot> | null>(null);
  const taskId = task.id;

  const release = React.useCallback(() => {
    launchingRef.current = false;
    releaseAfterRead.current = false;
    setLaunching(false);
    poller.current?.fast(false);
  }, []);

  // One loop per task and workspace; a new task or workspace starts from nothing (no old answer is ever shown).
  React.useEffect(() => {
    setSnap(null); setFailed(false); setGaveUp(false);
    const p = new RunPoller<Snapshot>({
      read: async () => {
        const [run, line] = await Promise.all([
          apiGet<TaskRunState>(`/api/tasks/${encodeURIComponent(taskId)}/run`, workspace),
          apiGet<TaskQueueView>('/api/task-queue', workspace).catch(() => null),
        ]);
        return { run, line };
      },
      onValue: (next) => {
        setSnap((old) => {
          // A run going on this page ended: the task and its owner changed too.
          if (unfinished(old?.run.run ?? null) && !unfinished(next.run.run)) queueMicrotask(() => changed.current());
          return next;
        });
        setFailed(false); setGaveUp(false);
        if (releaseAfterRead.current) release();
      },
      onFail: (_count, stopped) => {
        setFailed(true);
        // Gave up: what was shown may no longer be true, so it is no longer shown (and nothing can be started).
        if (stopped) { setGaveUp(true); setSnap(null); }
        if (releaseAfterRead.current) release();
      },
      delay: (v) => {
        const inLine = !!v.line?.items.some((i) => i.task_id === taskId && i.state !== 'not_started');
        return unfinished(v.run.run) || inLine ? 3000 : null;
      },
    });
    poller.current = p;
    p.refresh();
    return () => { p.stop(); if (poller.current === p) poller.current = null; };
  }, [taskId, workspace, release]);

  // The task changed on disk (a save, the run itself): read again.
  React.useEffect(() => { poller.current?.refresh(); }, [task.updated_at, task.file_revision]);

  const state = snap?.run ?? null;
  const line = snap?.line ?? null;
  const mine = line?.items.find((i) => i.task_id === taskId) ?? null;
  const going = unfinished(state?.run ?? null);
  const waiting = !!mine && mine.state !== 'not_started';
  const runnerReady = !!runner?.account_fingerprint && !(runner.problems?.length);
  const canStart = !!state && !failed && state.eligible.ok && !going && !waiting && !dirty && runnerReady
    && !!task.updated_at && !!task.file_revision;

  // The values a confirmation was asked for: if any changes while it is open, it closes as cancelled.
  const current = { workspace, seen: task.updated_at, revision: task.file_revision, account: runner?.account_fingerprint, dirty, canStart };
  const latest = React.useRef(current);
  latest.current = current;
  const open = React.useRef<{ frozen: typeof current; abort: AbortController } | null>(null);
  React.useEffect(() => {
    const o = open.current;
    if (!o) return;
    const f = o.frozen;
    if (f.workspace !== workspace || f.seen !== task.updated_at || f.revision !== task.file_revision || f.account !== runner?.account_fingerprint || dirty || !canStart) {
      o.abort.abort();
    }
  });

  const startTask = React.useCallback(async () => {
    if (launchingRef.current) return;
    const frozen = latest.current;
    if (!frozen.canStart || !frozen.seen || !frozen.revision || !frozen.account) return;
    launchingRef.current = true;
    setLaunching(true);
    const abort = new AbortController();
    open.current = { frozen, abort };
    const names = new Map((templates ?? []).map((tp) => [tp.id, tp.name]));
    const rows = task.deliverables.filter((d) => d.status !== 'cancelled');
    let ok: boolean;
    try {
      ok = await confirm({
        title: t('taskStart.confirmTitle', { title: task.title }),
        message: (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-2)' }}>
            <p style={{ margin: 0 }}>{t('taskStart.whole')}</p>
            <ul style={{ margin: 0, paddingLeft: 18 }}>
              {rows.map((d, i) => (
                <li key={d.id ?? i}>{d.id ?? '—'}{d.template_ref ? ` · ${names.get(d.template_ref) ?? d.template_ref}` : ''}{d.format ? ` (${d.format.toUpperCase()})` : ''}</li>
              ))}
            </ul>
            {runner?.account?.email && <p style={{ margin: 0 }}>{t('taskStart.account', { label: runner.label, account: runner.account.email })}</p>}
            <p style={{ margin: 0 }}>{t('taskStart.waits')}</p>
          </div>
        ),
        confirmLabel: t('taskStart.start'),
        signal: abort.signal,
      });
    } finally {
      open.current = null;
    }
    const now = latest.current;
    if (!ok) {
      if (abort.signal.aborted) notify.info(t('taskStart.changedWhileAsking'));
      release();
      return;
    }
    // Nothing changed between the click and the confirmation: started with exactly what was shown.
    if (now.workspace !== frozen.workspace || now.seen !== frozen.seen || now.revision !== frozen.revision || now.account !== frozen.account || now.dirty) {
      notify.info(t('taskStart.changedWhileAsking'));
      release();
      return;
    }
    poller.current?.fast(true);
    const from: StartFrom = { taskId, seen: frozen.seen!, revision: frozen.revision!, account: frozen.account! };
    const outcome = await startOrQueue(<T,>(p: string, body: Record<string, unknown>) => apiPost<T>(p, body, frozen.workspace), from);
    if (outcome.kind === 'started') {
      changed.current();
    } else if (outcome.kind === 'queued') {
      setSnap((old) => (old ? { ...old, line: outcome.line } : old));
      notify.info(t('taskQueue.added', { position: outcome.position }));
    } else {
      const title = outcome.queue ? t('taskQueue.couldNotAdd') : t('taskRun.couldNotStart');
      notify.error(outcome.key ? new Error(t(outcome.key)) : outcome.error, title);
    }
    // Held until the next read says what the server now has, so no second start can slip in meanwhile.
    releaseAfterRead.current = true;
    poller.current?.refresh();
  }, [confirm, notify, release, runner, t, task.deliverables, task.title, taskId, templates]);

  const value: TaskRunContextValue = {
    state, line, mine, failed, gaveUp, runner: runner ?? null, launching, canStart: canStart && !launching,
    refresh: () => poller.current?.refresh(),
    setLine: (l) => setSnap((old) => (old ? { ...old, line: l } : old)),
    startTask,
  };
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}
