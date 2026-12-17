import { useLanguage } from '@/i18n/LanguageProvider';
import { formatRelativeTime } from '@/utils/format';
import { DELIVERABLE_STEPS, type DeliverableProgress, type DeliverableStep } from '@/utils/deliverableProgress';

const STEP_KEY = {
  not_started: 'deliverableSteps.notStarted',
  in_progress: 'deliverableSteps.inProgress',
  draft_saved: 'deliverableSteps.draftSaved',
  complete: 'deliverableSteps.complete',
} as const satisfies Record<DeliverableStep, string>;

/**
 * Where one deliverable is, in plain words: the four steps with the current one marked and one sentence saying what
 * the task's folder shows. Facts only: it never says an assistant is working, since the app cannot see one.
 */
export default function DeliverableSteps({ progress }: { progress: DeliverableProgress }) {
  const { t } = useLanguage();
  const current = DELIVERABLE_STEPS.indexOf(progress.step);
  const finished = progress.step === 'complete';

  let sentence: string;
  if (progress.previous_version && progress.missing_file) sentence = t('deliverableSteps.previousVersionMissingHint');
  else if (progress.previous_version) sentence = t('deliverableSteps.previousVersionHint');
  else if (progress.missing_file) sentence = t('deliverableSteps.missingFileHint');
  else if (progress.step === 'not_started') sentence = t('deliverableSteps.notStartedHint');
  else if (progress.step === 'in_progress') sentence = t('deliverableSteps.inProgressHint');
  else if (progress.step === 'draft_saved') sentence = t('deliverableSteps.draftSavedHint', { when: formatRelativeTime(progress.file_saved_at!) });
  else sentence = t('deliverableSteps.completeHint');
  const warn = progress.missing_file || progress.previous_version;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
      <ol aria-label={t('deliverableSteps.label')} style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6, margin: 0, padding: 0, listStyle: 'none' }}>
        {DELIVERABLE_STEPS.map((step, i) => {
          const done = i < current || finished;
          const now = i === current && !finished;
          const colour = done ? 'var(--color-success)' : now ? 'var(--color-accent)' : 'var(--color-border)';
          return (
            <li key={step} aria-current={now ? 'step' : undefined}
              style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 'var(--text-xs)',
                color: now ? 'var(--color-text)' : 'var(--color-text-muted)', fontWeight: now ? 600 : 400, opacity: !now && !done ? 0.7 : 1 }}>
              {i > 0 && <span aria-hidden="true" style={{ width: 14, height: 1, background: 'var(--color-border)' }} />}
              <span aria-hidden="true" style={{ width: 8, height: 8, borderRadius: 'var(--radius-full)', flexShrink: 0, border: `1px solid ${colour}`, background: done || now ? colour : 'transparent' }} />
              <span>{t(STEP_KEY[step])}{done && <span className="sr-only"> ({t('deliverableSteps.done')})</span>}</span>
            </li>
          );
        })}
      </ol>
      <p style={{ margin: 0, fontSize: 'var(--text-xs)', color: warn ? 'var(--color-warning)' : 'var(--color-text-muted)' }}>{sentence}</p>
    </div>
  );
}
