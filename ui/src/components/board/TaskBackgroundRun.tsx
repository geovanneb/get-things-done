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
  const [busy, setBusy] = React.useState<'start' | 'stop' | null>(null);
  const [now, setNow] = React.useState(() => Date.now());
  const run = state?.run ?? null;
  const going = unfinished(run);
  // The page passes a new function each render: kept in a ref, so reading never re-runs because of it.
  const changed = React.useRef(onChanged);
  changed.current = onChanged;

  const read = React.useCallback(async () => {
    try {
      const next = await apiGet<TaskRunState>(`/api/tasks/${encodeURIComponent(taskId)}/run`, workspace);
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
  // While a run goes: checked one request at a time, and the clock ticks.
  React.useEffect(() => {
    if (!going) return;
    const poll = setInterval(() => void read(), POLL_MS);
    const tick = setInterval(() => setNow(Date.now()), 1000);
    return () => { clearInterval(poll); clearInterval(tick); };
  }, [going, read]);

  const label = runner?.label ?? 'Claude Code';
  const runnerProblem = runner && runner.problems.length ? runner.problems[0]!.message : null;

  const start = async () => {
    if (!seen || !revision || !runner?.account_fingerprint) return;
    setBusy('start');
    try {
      await apiPost(`/api/tasks/${encodeURIComponent(taskId)}/run`, { seen, seen_revision: revision, account: runner.account_fingerprint, kind: state?.eligible.kind ?? 'first' }, workspace);
      changed.current();
    } catch (err) {
      const key = refusalKey((err as { code?: unknown }).code);
      if (key) notify.error(new Error(t(key)), t('taskRun.couldNotStart'));
      else notify.error(err, t('taskRun.couldNotStart'));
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

  const eligible = state.eligible.ok && !runnerProblem;
  const rework = state.eligible.kind === 'rework';
  const reason = !state.eligible.ok
    ? (state.eligible.code === 'format' ? t('taskRun.no.format', { format: state.eligible.format ?? '' }) : t(notEligibleKey(state.eligible.code)))
    : runnerProblem;
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-2)', minWidth: 0 }}>
      {run && <Ended run={run} />}
      {eligible ? (
        <>
          <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: 'var(--space-1)' }}>
            <Button size="sm" variant="primary" loading={busy === 'start'} disabled={dirty || !seen || !revision || !runner?.account_fingerprint}
              title={dirty ? t('taskOwner.saveFirst') : undefined} onClick={() => void start()}>
              {rework ? t('taskRun.update') : t('taskRun.start')}
            </Button>
            <p style={{ margin: 0, fontSize: 'var(--text-xs)', color: 'var(--color-text-muted)', overflowWrap: 'anywhere' }}>
              {dirty ? t('taskOwner.saveFirst') : rework ? t('taskRun.updateHint', { label }) : t('taskRun.startHint', { label })}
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
  if (run.status === 'succeeded') {
    const date = run.ended_at ? formatDate(run.ended_at) : '';
    return <Notice tone="success">{run.kind === 'rework' ? <>{t('taskRun.reworkSucceeded', { date })}{run.kept === true && <> {t('taskRun.keptCopy')}</>}</> : t('taskRun.succeeded', { date })}</Notice>;
  }
  const findings = (run.findings ?? []).filter((f) => f.deliverable).slice(0, 3);
  return (
    <Notice tone={run.status === 'cancelled' ? 'info' : 'warning'}>
      {t(reasonKey(run.status, run.reason))}
      {findings.length > 0 && <> {t('taskRun.seeDeliverables', { list: findings.map((f) => f.deliverable).join(', ') })}</>}
      {run.kind === 'rework' && run.kept === true && <> {t('taskRun.keptCopy')}</>}
      {run.kind === 'rework' && run.kept === false && <> {t('taskRun.keptLost')}</>}
    </Notice>
  );
}
