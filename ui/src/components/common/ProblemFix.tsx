import React from 'react';
import { useNavigate } from 'react-router-dom';
import { useLanguage } from '@/i18n/LanguageProvider';
import { serverText } from '@/i18n/serverText';
import Button from '@/components/common/Button';
import Modal from '@/components/common/Modal';
import Notice from '@/components/common/Notice';
import { CommandBox } from '@/components/context-updates/shared';
import { PageWorkspace } from '@/hooks/usePageApi';
import AssistantAccountsSettings from '@/components/settings/AssistantAccountsSettings';
import { apiGet, apiPost } from '@/utils/api';
import { ReturnCheck, installUrl, problemFixes, type FixAction, type ProblemSource } from '@/utils/problemFix';
import type { AssistantId } from '@/types';

interface OpenResult { opened: boolean; reason?: 'no_terminal' | 'failed'; command: string }

/**
 * The buttons that fix an assistant problem, or open the fix ready to go (#522), wherever a runner or chat problem is
 * shown. Which buttons come from the problem's code (utils/problemFix.ts). After a fix is opened in another window, the
 * status is checked again when the user comes back to this one.
 */
export default function ProblemFix({ assistant, label, source, code, onCheck, checking = false, installPage, hide = [], workspace: pinned }: {
  assistant: AssistantId;
  /** The assistant's name, as the problem says it. */
  label: string;
  source: ProblemSource;
  code: string;
  /** Checks the status again; without it there is no Check again. */
  onCheck?: () => void;
  checking?: boolean;
  /** The install page the status named, if any. */
  installPage?: string | null;
  /** Buttons not to show here (Settings hides its own link). */
  hide?: FixAction[];
  /**
   * The workspace the problem was found in. The command shown and the terminal are bound to it: the server refuses
   * them once another workspace is open. Runner problems pass the status's own `workspace`.
   */
  workspace?: string;
}) {
  const { t } = useLanguage();
  const navigate = useNavigate();
  const pageWorkspace = React.useContext(PageWorkspace);
  const workspace = pinned ?? pageWorkspace;
  const [terminal, setTerminal] = React.useState(false);
  const [signIn, setSignIn] = React.useState(false);
  const recheck = React.useRef<ReturnCheck | null>(null);
  const check = React.useRef(onCheck);
  check.current = onCheck;
  recheck.current ??= new ReturnCheck(() => check.current?.());

  React.useEffect(() => {
    const back = () => { if (document.visibilityState !== 'hidden') recheck.current?.returned(); };
    window.addEventListener('focus', back);
    document.addEventListener('visibilitychange', back);
    return () => { window.removeEventListener('focus', back); document.removeEventListener('visibilitychange', back); };
  }, []);

  const fixes = problemFixes(source, code, assistant).filter((f) => !hide.includes(f) && (f !== 'check_again' || onCheck));
  if (!fixes.length) return null;
  const opened = () => recheck.current?.opened();

  return (
    <>
      <span style={{ display: 'flex', flexWrap: 'wrap', gap: 'var(--space-2)', alignItems: 'center' }}>
        {fixes.map((fix, i) => {
          const variant = i === 0 && fix !== 'check_again' ? 'primary' : 'secondary';
          if (fix === 'install') {
            return (
              <a key={fix} className={`gtd-btn gtd-btn--${variant} gtd-btn--sm`} href={installUrl(assistant, installPage)} target="_blank" rel="noopener noreferrer" onClick={opened}>
                {t('problemFix.install', { tool: label })}
              </a>
            );
          }
          if (fix === 'sign_in') return <Button key={fix} size="sm" variant={variant} onClick={() => setSignIn(true)}>{t('problemFix.signIn')}</Button>;
          if (fix === 'account_settings') return <Button key={fix} size="sm" variant={variant} onClick={() => navigate('/settings#assistant-accounts')}>{t('problemFix.accountSettings')}</Button>;
          if (fix === 'open_terminal') return <Button key={fix} size="sm" variant={variant} onClick={() => setTerminal(true)}>{t('problemFix.openTerminal', { tool: label })}</Button>;
          return <Button key={fix} size="sm" variant={variant} loading={checking} onClick={() => onCheck?.()}>{t('problemFix.checkAgain')}</Button>;
        })}
      </span>
      {terminal && <OpenTerminal assistant={assistant} label={label} workspace={workspace} onOpened={opened} onClose={() => setTerminal(false)} />}
      <Modal isOpen={signIn} onClose={() => { setSignIn(false); onCheck?.(); }} title={t('problemFix.signInTitle', { tool: label })} size="md"
        footer={<Button variant="primary" onClick={() => { setSignIn(false); onCheck?.(); }}>{t('problemFix.done')}</Button>}>
        {signIn && <AssistantAccountsSettings only={assistant} prepareSignIn onSignedIn={opened} />}
      </Modal>
    </>
  );
}

/**
 * One plain sentence first, then the terminal opens on an explicit click. The command stays under Details, with Copy,
 * for people who prefer to run it themselves, and is the main thing shown when no terminal could be opened.
 */
function OpenTerminal({ assistant, label, workspace, onOpened, onClose }: {
  assistant: AssistantId;
  label: string;
  workspace?: string;
  onOpened: () => void;
  onClose: () => void;
}) {
  const { t } = useLanguage();
  const [command, setCommand] = React.useState<string | null>(null);
  const [result, setResult] = React.useState<OpenResult | null>(null);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  // Why nothing can be opened from here: another workspace is open now, or the dashboard's sign-in cannot be reproduced.
  const [blocked, setBlocked] = React.useState<string | null>(null);
  const reason = React.useCallback((err: unknown) => ((err as { code?: string }).code === 'other_workspace'
    ? t('problemFix.otherWorkspace')
    : err instanceof Error && err.message ? serverText(err.message) : t('problemFix.terminalFailed')), [t]);

  React.useEffect(() => {
    let live = true;
    // Bound to the workspace the problem was found in: the server refuses it when another one is open now.
    apiGet<{ command: string }>(`/api/runner/terminal-command?assistant=${encodeURIComponent(assistant)}`, workspace)
      .then((r) => { if (live) setCommand(r.command); }, (err) => { if (live && (err as { status?: number }).status === 409) setBlocked(reason(err)); });
    return () => { live = false; };
  }, [assistant, workspace, reason]);

  const open = async () => {
    setBusy(true);
    setError(null);
    try {
      const r = await apiPost<OpenResult>('/api/runner/open-terminal', { assistant }, workspace);
      setResult(r);
      setCommand(r.command);
      if (r.opened) onOpened();
    } catch (err) {
      if ((err as { status?: number }).status === 409) setBlocked(reason(err)); else setError(reason(err));
    } finally { setBusy(false); }
  };

  const notOpened = result && !result.opened;
  return (
    <Modal isOpen onClose={onClose} title={t('problemFix.openTerminal', { tool: label })} size="md"
      footer={result?.opened || notOpened || blocked
        ? <Button variant="primary" onClick={onClose}>{t('problemFix.done')}</Button>
        : (
          <>
            <Button variant="ghost" onClick={onClose}>{t('cancel')}</Button>
            <Button variant="primary" loading={busy} onClick={() => void open()}>{t('problemFix.openTerminalButton')}</Button>
          </>
        )}>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-3)', fontSize: 'var(--text-sm)' }}>
        {blocked
          ? <Notice tone="warning">{blocked}</Notice>
          : result?.opened
            ? <Notice tone="success">{t('problemFix.terminalOpened')}</Notice>
            : <p style={{ margin: 0 }}>{t('problemFix.terminalBefore', { tool: label })}</p>}
        {notOpened && <Notice tone="warning">{result.reason === 'no_terminal' ? t('problemFix.noTerminal') : t('problemFix.terminalFailed')}</Notice>}
        {error && <Notice tone="critical">{error}</Notice>}
        {command && !blocked && (notOpened
          ? <CommandBox command={command} label={t('problemFix.commandHint')} emphasis />
          : (
            <details>
              <summary style={{ cursor: 'pointer', color: 'var(--color-text-secondary)' }}>{t('problemFix.details')}</summary>
              <div style={{ marginTop: 'var(--space-2)' }}><CommandBox command={command} label={t('problemFix.commandHint')} /></div>
            </details>
          ))}
      </div>
    </Modal>
  );
}
