import React, { useEffect, useRef } from 'react';
import { useLanguage } from '@/i18n/LanguageProvider';
import Button from '@/components/common/Button';
import { useConfirm } from '@/components/common/ConfirmDialog';
import { savingChoice } from '@/utils/recordingUpload';
import { useRecorder } from './RecordingProvider';

/**
 * The recording banner, kept apart from the rest of the dashboard: a part of it that fails to draw shows a small panel
 * with what matters (what is happening, the warning or error, Stop and save), and never takes the recorder with it. The
 * recorder sits above every error boundary, so a page that fails, or this banner, leaves the recording running. Each
 * recording starts with the full banner again.
 */
export function RecordingBannerArea({ children }: { children: React.ReactNode }) {
  const { meetingId } = useRecorder();
  return <RecordingBannerBoundary key={meetingId ?? 'none'}>{children}</RecordingBannerBoundary>;
}

class RecordingBannerBoundary extends React.Component<{ children: React.ReactNode }, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }

  componentDidCatch(error: unknown): void {
    console.error('[recording] the banner could not be shown:', error);
  }

  render(): React.ReactNode {
    return this.state.failed ? <FallbackBanner onRetry={() => this.setState({ failed: false })} /> : this.props.children;
  }
}

function FallbackBanner({ onRetry }: { onRetry: () => void }) {
  const { t } = useLanguage();
  const r = useRecorder();
  const confirm = useConfirm();
  // Its confirmations end with the recording they were opened for, also when this panel goes.
  const prompt = useRef<AbortController | null>(null);
  const live = r.status === 'recording' || r.status === 'saving';
  useEffect(() => { if (!live) { prompt.current?.abort(); prompt.current = null; } }, [live, r.meetingId]);
  useEffect(() => () => prompt.current?.abort(), []);
  if (r.status === 'idle' && !r.notice) return null;
  const choice = r.status === 'saving' ? savingChoice(r) : null;
  const less = t('recordingBanner.lessThanASecond');
  // Saved is never overstated, what may be lost is never understated.
  const saved = (n: number) => (n > 0 && n < 1 ? less : `${Math.floor(n)} s`);
  const atRisk = (n: number) => (n > 0 && n < 1 ? less : `${Math.ceil(n)} s`);
  const ask = async (options: Omit<Parameters<typeof confirm>[0], 'signal'>): Promise<boolean> => {
    prompt.current?.abort();
    const controller = new AbortController();
    prompt.current = controller;
    const ok = await confirm({ ...options, signal: controller.signal });
    if (prompt.current === controller) prompt.current = null;
    return ok && !controller.signal.aborted;
  };
  const line: React.CSSProperties = { margin: 0, fontSize: 'var(--text-xs)' };
  const headline = r.status === 'failed' ? t('recordingBanner.theRecordingStopped')
    : r.status === 'idle' ? r.notice
      : `${r.status === 'saving' ? t('saving') : t('queuedMeetingActions.recording')} ${r.title}`;
  return (
    <div role="region" aria-label={t('queuedMeetingActions.recording')} className="gtd-card" style={{
      position: 'fixed', right: 'var(--space-4)', bottom: 'var(--space-4)', zIndex: 'var(--z-floating)', width: 340, maxWidth: 'calc(100vw - 32px)',
      padding: 'var(--space-3) var(--space-4)', boxShadow: 'var(--shadow-md)', gap: 'var(--space-2)', fontSize: 'var(--text-sm)', overflowWrap: 'anywhere',
    }}>
      <p role="status" style={{ margin: 0, fontWeight: 600 }}>{headline}</p>
      {r.status === 'failed' && r.error && <p role="alert" style={line}>{r.error}</p>}
      {r.status === 'saving' && <p style={line}>{t('recordingBanner.savedAndUnsent', { saved: saved(r.saved), unsent: atRisk(r.unsent) })}</p>}
      {r.warning && <p role="alert" style={{ ...line, color: 'var(--color-warning)' }}>{r.warning}</p>}
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
        {r.status === 'recording' && <Button size="sm" variant="primary" onClick={() => void r.stop()}>{t('recordingBanner.stopAndSave')}</Button>}
        {choice === 'stop-trying' && (
          <Button size="sm" variant="primary" onClick={async () => { if (await ask({ title: t('recordingBanner.finishWithSavedTitle'), message: t('recordingBanner.finishWithSavedMessage', { saved: saved(r.saved), unsent: atRisk(r.unsent) }), confirmLabel: t('recordingBanner.finishWithSavedConfirm'), tone: 'danger' })) r.finishWithSaved(); }}>
            {t('recordingBanner.stopTrying')}
          </Button>
        )}
        {choice === 'keep-trying' && <Button size="sm" variant="primary" onClick={r.retryNow}>{t('recordingBanner.keepTrying')}</Button>}
        {(r.status === 'recording' || r.status === 'saving') && r.meetingId && (
          <Button size="sm" variant="ghost" onClick={async () => {
            const meetingId = r.meetingId!;
            if (await ask({ title: t('recordingBanner.discardTitle', { title: r.title }), message: t('recordingBanner.discardMessage'), confirmLabel: t('recordingBanner.discardRecording'), tone: 'danger' })) void r.discard(meetingId);
          }}>{t('recordingBanner.discard')}</Button>
        )}
        {(r.status === 'failed' || r.status === 'idle') && <Button size="sm" variant="ghost" onClick={r.dismiss}>{t('recordingBanner.ok')}</Button>}
        <Button size="sm" variant="ghost" onClick={onRetry}>{t('recordingBanner.showPanelAgain')}</Button>
      </div>
    </div>
  );
}
