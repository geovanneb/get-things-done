import React from 'react';
import { useLanguage } from '@/i18n/LanguageProvider';
import { serverText } from '@/i18n/serverText';
import Notice from '@/components/common/Notice';
import ProblemFix from '@/components/common/ProblemFix';
import { apiGet } from '@/utils/api';
import { assistantOf } from '@/utils/problemFix';
import type { RunnerStatus } from '@/types';

/**
 * Settings → Assistant accounts: what keeps the background runner from working in this workspace, if anything, with
 * the button that fixes it (#522). Nothing is shown while it is ready or could not be asked.
 */
export default function RunnerProblem() {
  const { t } = useLanguage();
  const [runner, setRunner] = React.useState<RunnerStatus | null>(null);
  const [checking, setChecking] = React.useState(false);
  const generation = React.useRef(0);
  const check = React.useCallback(() => {
    const mine = ++generation.current;
    setChecking(true);
    apiGet<RunnerStatus>('/api/runner').then((r) => { if (mine === generation.current) setRunner(r); }, () => { if (mine === generation.current) setRunner(null); })
      .finally(() => { if (mine === generation.current) setChecking(false); });
  }, []);
  React.useEffect(() => {
    check();
    const current = generation;
    return () => { current.current++; };
  }, [check]);

  const problem = runner?.problems[0];
  if (!runner || !problem) return null;
  return (
    <Notice tone="warning" title={t('problemFix.runnerNotReady', { tool: runner.label })}>
      <span style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-2)' }}>
        <span>{serverText(problem.message)}</span>
        <ProblemFix assistant={assistantOf(runner.id)} label={runner.label} source="runner" code={problem.code} installPage={runner.install_url}
          onCheck={check} checking={checking} hide={['account_settings']} workspace={runner.workspace} />
      </span>
    </Notice>
  );
}
