import { useLanguage } from '@/i18n/LanguageProvider';
import React from 'react';
import Button from '@/components/common/Button';
import Notice from '@/components/common/Notice';
import { useApi } from '@/hooks/useApi';
import { useAppState } from '@/store';
import { useNotify } from '@/hooks/useNotify';
import { apiGet, apiPost } from '@/utils/api';
import { elapsed } from '@/utils/runSteps';
import type { RunnerStatus } from '@/types';
import type { TaskRunState, TaskRunView } from '@/utils/taskRun';
import { reasonKey, refusalKey, stepKey, unfinished, notEligibleKey, QUIET_MS } from '@/utils/taskRun';
import { formatDate } from '@/utils/format';
import type { QueueEntry, TaskQueueView } from '@/utils/taskQueue';
import { joinsLine, notStartedKey, pausedKey, queueRefusalKey } from '@/utils/taskQueue';

const POLL_MS = 3000;

/**
 * Runs the task in the background from the task page (#585 part 5): the dashboard's Claude Code works on it with no
 * window, and the page shows how it goes (time, current step, Stop) and how it ended, worded here from fixed codes.
 * Only a first run of Markdown or HTML deliverables for now; when the task cannot run in the background the reason is
 * said and the way to run it yourself (`manual`) is shown as the main option.
 */
export default function TaskBackgroundRun({ taskId, seen, revision, dirty, onChanged, manual }: {
  taskId: string;
  /** The version on screen: the run starts only from it. */
  seen: string | undefined;
  revision: string | undefined;
  dirty: boolean;
  /** A run started, stopped or ended: read the task and its owner again. */
  onChanged: () => void;
  /** Run it yourself (Run in … and the command), folded while a background run is offered. */
  manual: React.ReactNode;
}) {
  const { t } = useLanguage();
  const notify = useNotify();
  // Every request names the workspace this page shows: the server refuses it when another one is open.
  const workspace = useAppState().workspace?.path ?? undefined;
  const { data: runner } = useApi<RunnerStatus>('/api/runner');
  const [state, setState] = React.useState<TaskRunState | null>(null);
  const [failed, setFailed] = React.useState(false);
  const [busy, setBusy] = React.useState<'start' | 'stop' | 'line' | null>(null);
  // The waiting line (#585 part 5b): where this task is in it, if it is.
  const [line, setLine] = React.useState<TaskQueueView | null>(null);
  const [now, setNow] = React.useState(() => Date.now());
  const run = state?.run ?? null;
  const going = unfinished(run);
  const mine: QueueEntry | null = line?.items.find((i) => i.task_id === taskId) ?? null;
  const inLine = !!mine && mine.state !== 'not_started' && !going;
  // The page passes a new function each render: kept in a ref, so reading never re-runs because of it.
  const changed = React.useRef(onChanged);
  changed.current = onChanged;

  const read = React.useCallback(async () => {
    try {
      const [next, queue] = await Promise.all([
        apiGet<TaskRunState>(`/api/tasks/${encodeURIComponent(taskId)}/run`, workspace),
        apiGet<TaskQueueView>('/api/task-queue', workspace).catch(() => null),
      ]);
      setLine(queue);
      setState((old) => {
        // An earlier run going in this page ended: the task and its owner changed too.
        if (unfinished(old?.run ?? null) && !unfinished(next.run)) queueMicrotask(() => changed.current());
        return next;
      });
      setFailed(false);
    } catch {
      setFailed(true);
    }
  }, [taskId, workspace]);

  React.useEffect(() => { void read(); }, [read, seen, revision]);
  // While a start is being checked: read every second, so the run (and its Stop) shows as soon as the server has it.
  React.useEffect(() => {
    if (busy !== 'start') return;
    const poll = setInterval(() => void read(), 1000);
    return () => clearInterval(poll);
  }, [busy, read]);
  // While a run goes (or the task waits in line): checked one request at a time, and the clock ticks.
  React.useEffect(() => {
    if (!going && !inLine) return;
    const poll = setInterval(() => void read(), POLL_MS);
    const tick = setInterval(() => setNow(Date.now()), 1000);
    return () => { clearInterval(poll); clearInterval(tick); };
  }, [going, inLine, read]);

  const label = runner?.label ?? 'Claude Code';
  const runnerProblem = runner && runner.problems.length ? runner.problems[0]!.message : null;

  const start = async () => {
    if (!seen || !revision || !runner?.account_fingerprint) return;
    setBusy('start');
    try {
      await apiPost(`/api/tasks/${encodeURIComponent(taskId)}/run`, { seen, seen_revision: revision, account: runner.account_fingerprint }, workspace);
      changed.current();
    } catch (err) {
      const code = (err as { code?: unknown }).code;
      // Another run is going: the task waits in line instead, in the same click.
      if (joinsLine(code)) {
        await addToLine();
        return;
      }
      const key = refusalKey(code);
      if (key) notify.error(new Error(t(key)), t('taskRun.couldNotStart'));
      else notify.error(err, t('taskRun.couldNotStart'));
    } finally {
      setBusy(null);
      void read();
    }
  };
  const addToLine = async () => {
    if (!seen || !revision || !runner?.account_fingerprint) return;
    try {
      const view = await apiPost<TaskQueueView>('/api/task-queue', { task_id: taskId, seen, seen_revision: revision, account: runner.account_fingerprint }, workspace);
      setLine(view);
      const position = view.items.find((i) => i.task_id === taskId)?.position ?? 1;
      notify.info(t('taskQueue.added', { position }));
    } catch (err) {
      const code = (err as { code?: unknown }).code;
      const key = queueRefusalKey(code) ?? (typeof code === 'string' ? (refusalKey(code) ?? notEligibleKey(code)) : null);
      if (key) notify.error(new Error(t(key)), t('taskQueue.couldNotAdd'));
      else notify.error(err, t('taskQueue.couldNotAdd'));
    }
  };
  const changeLine = async (pathname: string, body?: Record<string, unknown>) => {
    setBusy('line');
    try {
      setLine(await apiPost<TaskQueueView>(`/api/task-queue/${pathname}`, body, workspace));
    } catch (err) {
      const key = queueRefusalKey((err as { code?: unknown }).code);
      if (key) notify.error(new Error(t(key)), t('taskQueue.couldNotChange'));
      else notify.error(err, t('taskQueue.couldNotChange'));
    } finally {
      setBusy(null);
      void read();
    }
  };
  const stop = async () => {
    if (!run) return;
    setBusy('stop');
    try {
      await apiPost(`/api/tasks/${encodeURIComponent(taskId)}/run/cancel`, { run_id: run.run_id }, workspace);
    } catch (err) {
      const key = refusalKey((err as { code?: unknown }).code);
      if (key) notify.error(new Error(t(key)), t('taskRun.couldNotStop'));
      else notify.error(err, t('taskRun.couldNotStop'));
    } finally {
      setBusy(null);
      void read();
      changed.current();
    }
  };

  if (failed && !state) {
    return <Notice tone="warning" action={<Button size="sm" variant="secondary" onClick={() => void read()}>{t('taskOwner.checkAgain')}</Button>}>{t('taskRun.unchecked')}</Notice>;
  }
  if (!state) return <>{manual}</>;

  if (going && run) return <Going run={run} label={label} now={now} stopping={busy === 'stop'} onStop={() => void stop()} />;

  if (inLine && mine && line) {
    return <InLine entry={mine} line={line} busy={busy === 'line'} onChange={(p, b) => void changeLine(p, b)} />;
  }

  const eligible = state.eligible.ok && !runnerProblem;
  const reason = !state.eligible.ok
    ? (state.eligible.code === 'format' ? t('taskRun.no.format', { format: state.eligible.format ?? '' }) : t(notEligibleKey(state.eligible.code)))
    : runnerProblem;
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-2)', minWidth: 0 }}>
      {mine && mine.state === 'not_started' && (
        <Notice tone="warning" action={line?.where === 'here' ? (
          <Button size="sm" variant="secondary" loading={busy === 'line'} onClick={() => void changeLine('remove', { queue_id: mine.queue_id })}>{t('taskQueue.remove')}</Button>
        ) : undefined}>
          {t('taskQueue.notStartedTitle')} {t(notStartedKey(mine.reason))}
        </Notice>
      )}
      {run && <Ended run={run} />}
      {eligible ? (
        <>
          <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: 'var(--space-1)' }}>
            <Button size="sm" variant="primary" loading={busy === 'start'} disabled={dirty || !seen || !revision || !runner?.account_fingerprint}
              title={dirty ? t('taskOwner.saveFirst') : undefined} onClick={() => void start()}>
              {t('taskRun.start')}
            </Button>
            <p style={{ margin: 0, fontSize: 'var(--text-xs)', color: 'var(--color-text-muted)', overflowWrap: 'anywhere' }}>
              {dirty ? t('taskOwner.saveFirst') : t('taskRun.startHint', { label })}
              {!dirty && runner?.account?.email && <> {t('taskRun.account', { account: runner.account.email })}</>}
            </p>
          </div>
          <details>
            <summary style={{ fontSize: 'var(--text-xs)', color: 'var(--color-text-secondary)', cursor: 'pointer' }}>{t('taskRun.orYourself')}</summary>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-2)', marginTop: 'var(--space-2)' }}>{manual}</div>
          </details>
        </>
      ) : (
        <>
          {reason && <p style={{ margin: 0, fontSize: 'var(--text-xs)', color: 'var(--color-text-muted)', overflowWrap: 'anywhere' }}>{reason}</p>}
          {manual}
        </>
      )}
    </div>
  );
}

/** The task waits in line: its number, Remove, and the line's pause state with its action. */
function InLine({ entry, line, busy, onChange }: {
  entry: QueueEntry; line: TaskQueueView; busy: boolean; onChange: (path: string, body?: Record<string, unknown>) => void;
}) {
  const { t } = useLanguage();
  const here = line.where === 'here';
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-2)', minWidth: 0 }}>
      <p role="status" style={{ margin: 0, fontSize: 'var(--text-sm)', overflowWrap: 'anywhere' }}>
        {!here ? t('taskQueue.elsewhere') : entry.state === 'starting' ? t('taskQueue.starting') : t('taskQueue.waiting', { position: entry.position ?? 1 })}
      </p>
      {here && line.paused && (
        <Notice tone="warning" action={<Button size="sm" variant="secondary" loading={busy} onClick={() => onChange('resume', { generation: line.generation })}>{t('taskQueue.resume')}</Button>}>
          {t(pausedKey(line.paused_reason))}
        </Notice>
      )}
      {here && entry.state === 'waiting' && (
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 'var(--space-2)' }}>
          <Button size="sm" variant="secondary" loading={busy} onClick={() => onChange('remove', { queue_id: entry.queue_id })}>{t('taskQueue.remove')}</Button>
          {!line.paused && <Button size="sm" variant="ghost" disabled={busy} onClick={() => onChange('pause')}>{t('taskQueue.pause')}</Button>}
        </div>
      )}
    </div>
  );
}

/** A run going: what runs and for how long, the step it is on, a quiet warning, and Stop. */
function Going({ run, label, now, stopping, onStop }: { run: TaskRunView; label: string; now: number; stopping: boolean; onStop: () => void }) {
  const { t } = useLanguage();
  const since = Date.parse(run.started_at);
  const last = run.steps?.at(-1);
  const lastAt = run.last_step_at ? Date.parse(run.last_step_at) : since;
  const quiet = run.status === 'running' && Number.isFinite(lastAt) && now - lastAt >= QUIET_MS ? Math.floor((now - lastAt) / 60_000) : null;
  const ending = run.status === 'ending';
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-2)', minWidth: 0 }}>
      <div style={{ display: 'flex', alignItems: 'flex-start', gap: 'var(--space-2)' }}>
        <svg aria-hidden="true" width={16} height={16} viewBox="0 0 24 24" fill="none" className="gtd-spin" style={{ flexShrink: 0, marginTop: 2 }}>
          <circle cx="12" cy="12" r="10" stroke="var(--color-border-strong)" strokeWidth="3" />
          <path d="M12 2a10 10 0 0 1 10 10" stroke="var(--color-accent)" strokeWidth="3" strokeLinecap="round" />
        </svg>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 }}>
          <span style={{ fontSize: 'var(--text-sm)' }}>
            <strong>{ending ? t('taskRun.ending') : t('taskRun.working', { label })}</strong>
            {Number.isFinite(since) && <span style={{ color: 'var(--color-text-muted)' }}> · {elapsed(now - since)}</span>}
          </span>
          {!ending && run.local === false && (
            <span style={{ fontSize: 'var(--text-xs)', color: 'var(--color-text-secondary)', overflowWrap: 'anywhere' }}>{t('taskRun.elsewhere')}</span>
          )}
          {!ending && run.local !== false && (
            <span role="status" aria-live="polite" style={{ fontSize: 'var(--text-xs)', color: 'var(--color-text-secondary)', overflowWrap: 'anywhere' }}>
              {last
                ? <>{t('runProgress.step')} {run.step_count ?? run.steps?.length ?? 0} · {t(stepKey(last.kind))}{last.deliverable ? ` ${last.deliverable}` : ''}</>
                : t('starting')}
            </span>
          )}
        </div>
      </div>
      {quiet !== null && <p style={{ margin: 0, fontSize: 'var(--text-xs)', color: 'var(--color-warning)' }}>{t('taskRun.quiet', { minutes: quiet })}</p>}
      {ending && <p style={{ margin: 0, fontSize: 'var(--text-xs)', color: 'var(--color-text-muted)' }}>{t('taskRun.endingHint')}</p>}
      {run.local !== false && !ending && (
        <div><Button size="sm" variant="secondary" loading={stopping} onClick={onStop}>{t('taskRun.stop')}</Button></div>
      )}
    </div>
  );
}

/** How the last run ended, in plain words from its codes. */
function Ended({ run }: { run: TaskRunView }) {
  const { t } = useLanguage();
  // An earlier run of a task that changed since: said as history, never as the task's state now.
  if (run.earlier) {
    const date = run.ended_at ? formatDate(run.ended_at) : '';
    return <p style={{ margin: 0, fontSize: 'var(--text-xs)', color: 'var(--color-text-muted)' }}>{t(run.status === 'succeeded' ? 'taskRun.earlierSucceeded' : 'taskRun.earlierOther', { date })}</p>;
  }
  // Said as what happened then (with its date): the output check below says what is there now.
  if (run.status === 'succeeded') return <Notice tone="success">{t('taskRun.succeeded', { date: run.ended_at ? formatDate(run.ended_at) : '' })}</Notice>;
  const findings = (run.findings ?? []).filter((f) => f.deliverable).slice(0, 3);
  return (
    <Notice tone={run.status === 'cancelled' ? 'info' : 'warning'}>
      {t(reasonKey(run.status, run.reason))}
      {findings.length > 0 && <> {t('taskRun.seeDeliverables', { list: findings.map((f) => f.deliverable).join(', ') })}</>}
    </Notice>
  );
}
