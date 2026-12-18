import { languageName } from '@/i18n/serverText';
import { useLanguage } from '@/i18n/LanguageProvider';
import { rich } from '@/i18n/rich';
import React, { useEffect, useRef } from 'react';
import Notice from '@/components/common/Notice';
import { useConfirm } from '@/components/common/ConfirmDialog';
import { Link, useLocation } from 'react-router-dom';
import { focusRecordingStop, QUIET_STOP_ID, useRecorder } from './RecordingProvider';
import { isDesktopApp } from '@/utils/desktop';
import { declineNotifications, notificationsDeclined, offerNotifications, quietMinutes } from '@/utils/quietReminder';
import Button from '@/components/common/Button';
import { savingChoice } from '@/utils/recordingUpload';

function clock(seconds: number): string {
  const s = Math.floor(seconds);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${Math.floor(s / 3600)}:${pad(Math.floor(s / 60) % 60)}:${pad(s % 60)}`;
}

/** A duration as a clock, except a part of a second, which would show as 0:00:00 and look like nothing. */
function duration(seconds: number, lessThanASecond: string): string {
  return seconds > 0 && seconds < 1 ? lessThanASecond : clock(seconds);
}

function Meter({ label, level }: { label: string; level: number }) {
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 'var(--text-xs)', color: 'var(--color-text-muted)' }}>
      <span style={{ width: 70 }}>{label}</span>
      <div aria-hidden style={{ flex: 1, height: 4, borderRadius: 2, background: 'var(--color-surface-hover)', overflow: 'hidden' }}>
        <div style={{ height: '100%', width: `${Math.min(100, Math.sqrt(level) * 100)}%`, background: 'var(--color-success, var(--color-text-muted))' }} />
      </div>
    </div>
  );
}

/**
 * The live transcript heard another language than the one set (or, in Auto, nearly only one language): switch to it,
 * or keep what is set. Switching from a set language applies from where that language started.
 */
function LanguageSuggestion() {
  const { t } = useLanguage();
  const r = useRecorder();
  const s = r.suggestion!;
  const current = r.language === 'auto' ? t('recordingBanner.auto') : r.languages.find((l) => l.id === r.language)?.label ?? r.language;
  return (
    <div role="status" style={{ display: 'flex', flexDirection: 'column', gap: 6, padding: '8px 10px', borderRadius: 'var(--radius-md)', background: 'var(--color-warning-subtle)', border: '1px solid color-mix(in oklch, var(--color-warning) 40%, transparent)' }}>
      <span style={{ fontSize: 'var(--text-sm)' }}>
        {s.mode === 'auto'
          ? <>{rich(t, 'recordingBanner.mostSpeechSoundsLikeSet', { strong: <strong>{s.label}</strong> })}</>
          : <>{rich(t, 'recordingBanner.thisSoundsLikeButThe', { strong: <strong>{s.label}</strong>, current: current })}</>}
      </span>
      <div style={{ display: 'flex', gap: 8 }}>
        <Button size="sm" variant="primary" onClick={() => void r.answerSuggestion('switch', s.id)}>{s.mode === 'auto' ? t('recordingBanner.set', { label: s.label }) : t('recordingBanner.switchTo', { label: s.label })}</Button>
        <Button size="sm" variant="ghost" onClick={() => void r.answerSuggestion('keep', s.id)}>{rich(t, 'recordingBanner.keep', { current: current })}</Button>
      </div>
    </div>
  );
}

/**
 * After Stop and save: how much the server already saved and how much waits in this page, and whether the server can
 * be reached. The unsent part is never shown as saved.
 */
function SavingProgress() {
  const { t } = useLanguage();
  const r = useRecorder();
  const line: React.CSSProperties = { fontSize: 'var(--text-xs)', color: 'var(--color-text-muted)', margin: 0 };
  const warn: React.CSSProperties = { ...line, color: 'var(--color-warning)' };
  const less = t('recordingBanner.lessThanASecond');
  return (
    <>
      <p role="status" style={line}>{t('recordingBanner.savedAndUnsent', { saved: duration(r.saved, less), unsent: duration(r.unsent, less) })}</p>
      {r.offline && (r.gaveUp
        ? <p role="status" style={warn}>{t('recordingBanner.finishingWithSaved', { saved: duration(r.saved, less) })}</p>
        // A nearly full disk is said by the banner's warning: the server answers, so it is not a connection problem.
        : r.unsent > 0
          ? (r.diskFull ? null : <p role="status" style={warn}>{t('recordingBanner.serverUnreachableTrying')}</p>)
          : <p role="status" style={warn}>{t('recordingBanner.allSavedWaitingToFinish')}</p>)}
      {savingChoice(r) === 'keep-trying' && <p role="status" style={warn}>{t('recordingBanner.nothingConfirmedYet')}</p>}
    </>
  );
}

/**
 * Nobody has spoken for a while: has the meeting ended? The banner's own Stop and save answers it; Keep recording asks
 * again only after speech resumes and it goes quiet again. Announced by the banner's live region, once per reminder;
 * the focus stays where the user is working, and after Keep goes to Stop and save.
 */
function QuietQuestion() {
  const { t } = useLanguage();
  const r = useRecorder();
  const q = r.quiet!;
  return (
    <Notice tone="warning" announce={false} title={t('recordingQuiet.question', { minutes: q.minutes })}>
      <p style={{ margin: '2px 0 6px', fontSize: 'var(--text-xs)' }}>{t('recordingQuiet.keepHint')}</p>
      <div>
        <Button size="sm" variant="secondary" onClick={() => { r.answerQuiet('keep', q.id); focusRecordingStop(); }}>{t('recordingQuiet.keep')}</Button>
      </div>
    </Notice>
  );
}

/**
 * In a browser that was never asked: offer, once, to allow notifications, so the quiet question also reaches someone
 * in another app or tab. The browser's own prompt comes only from Allow; Not now is remembered in this browser.
 */
function NotificationOffer() {
  const { t } = useLanguage();
  const [answered, setAnswered] = React.useState(false);
  const permission = typeof Notification === 'undefined' ? null : Notification.permission;
  if (answered || !offerNotifications({ desktop: isDesktopApp(), permission, quietMinutes: quietMinutes(), declined: notificationsDeclined() })) return null;
  return (
    <Notice tone="info">
      <p style={{ margin: '0 0 6px', fontSize: 'var(--text-xs)' }}>{t('recordingQuiet.offerText')}</p>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
        <Button size="sm" variant="secondary" onClick={() => { void Notification.requestPermission().catch(() => undefined).finally(() => setAnswered(true)); }}>{t('recordingQuiet.offerAllow')}</Button>
        <Button size="sm" variant="ghost" onClick={() => { declineNotifications(); setAnswered(true); }}>{t('recordingQuiet.offerLater')}</Button>
      </div>
    </Notice>
  );
}

/** Shows on every view while a recording runs: what is captured, what is really saved, and how to stop. */
export function RecordingBanner() {
  const { t } = useLanguage();
  const confirm = useConfirm();
  const r = useRecorder();
  const onMeetings = useLocation().pathname === '/meetings';
  // A Discard confirmation belongs to the recording it was opened for: it closes when that one finishes.
  const discardDialog = useRef<{ meetingId: string | null; controller: AbortController } | null>(null);
  const live = r.status === 'recording' || r.status === 'saving';
  useEffect(() => {
    const open = discardDialog.current;
    if (open && (!live || open.meetingId !== r.meetingId)) { open.controller.abort(); discardDialog.current = null; }
  }, [live, r.meetingId]);
  // Gone (a new recording, or the banner could not be drawn): its open Discard confirmation goes with it.
  useEffect(() => () => { discardDialog.current?.controller.abort(); discardDialog.current = null; }, []);
  const askDiscard = async () => {
    const meetingId = r.meetingId;
    if (!meetingId) return;
    const controller = new AbortController();
    discardDialog.current = { meetingId, controller };
    const ok = await confirm({ title: t('recordingBanner.discardTitle', { title: r.title }), message: t('recordingBanner.discardMessage'), confirmLabel: t('recordingBanner.discardRecording'), tone: 'danger', signal: controller.signal });
    if (discardDialog.current?.controller === controller) discardDialog.current = null;
    if (ok && !controller.signal.aborted) void r.discard(meetingId);
  };
  const choice = r.status === 'saving' ? savingChoice(r) : null;
  if (r.status === 'idle' && !r.notice) return null;
  const line: React.CSSProperties = { fontSize: 'var(--text-xs)', color: 'var(--color-text-muted)', margin: 0 };
  return (
    <div role="region" aria-label={t('queuedMeetingActions.recording')} className="gtd-card" style={{
      position: 'fixed', right: 'var(--space-4)', bottom: 'calc(var(--space-4) + var(--chat-launcher-space, 0px))', zIndex: 'var(--z-floating)', width: 340, maxWidth: 'calc(100vw - 32px)',
      padding: 'var(--space-3) var(--space-4)', boxShadow: 'var(--shadow-md)', gap: 'var(--space-2)', fontSize: 'var(--text-sm)',
    }}>
      {r.notice && r.status === 'idle' && (
        <>
          <p role="status" style={{ margin: 0 }}>{r.notice}</p>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            {!onMeetings && r.lastMeetingId && <Link to="/meetings" className="gtd-link">{t('recordingBanner.openTranscript')}</Link>}
            <Button size="sm" variant="ghost" onClick={r.dismiss}>{t('recordingBanner.ok')}</Button>
          </div>
        </>
      )}
      {r.status === 'starting' && <p style={{ margin: 0 }}>{t('recordingBanner.startingTheMicrophone')}</p>}
      {(r.status === 'recording' || r.status === 'saving') && (
        <>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontWeight: 600 }}>
            <span aria-hidden className={r.status === 'recording' ? 'recording-dot' : undefined} style={{ width: 10, height: 10, borderRadius: 'var(--radius-full)', background: 'var(--color-critical)' }} />
            <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{r.status === 'saving' ? t('saving') : t('queuedMeetingActions.recording')} {r.title}</span>
            <span style={{ fontFamily: 'var(--font-mono)' }}>{clock(r.elapsed)}</span>
          </div>
          <Meter label={t('recordMeetingModal.microphone')} level={r.level} />
          {r.systemLevel !== null && <Meter label={t('recordingBanner.computer')} level={r.systemLevel} />}
          {r.status === 'recording'
            ? <p style={line}>{rich(t, 'recordingBanner.savedOfCaptured', { clock: clock(r.saved), clock2: clock(r.captured), value: r.systemLevel === null ? t('recordingBanner.microphoneOnlyPeopleHeardThrough') : '' })}</p>
            : <SavingProgress />}
          {r.gap > 0 && <p role="status" style={{ ...line, color: 'var(--color-warning)' }}>{rich(t, 'recordingBanner.ofThisMeetingWasNot', { clock: clock(r.gap) })}</p>}
          {r.status === 'recording' && r.languages.length > 0 && (
            <label style={{ ...line, display: 'flex', alignItems: 'center', gap: 8 }}>
              <span style={{ flexShrink: 0 }}>{t('recordMeetingModal.spokenLanguage')}</span>
              <select aria-label={t('recordMeetingModal.spokenLanguage')} value={r.language} onChange={(e) => void r.setLanguage(e.target.value)}
                className="gtd-control gtd-control--sm" style={{ flex: 1 }}>
                <option value="auto">{t('recordingBanner.auto')}</option>
                {r.languages.filter((l) => l.common).map((l) => <option key={l.id} value={l.id}>{languageName(l.id, l.label)}</option>)}
                {r.languages.some((l) => !l.common) && (
                  <optgroup label={t('recordMeetingModal.otherLanguages')}>
                    {r.languages.filter((l) => !l.common).map((l) => <option key={l.id} value={l.id}>{languageName(l.id, l.label)}</option>)}
                  </optgroup>
                )}
              </select>
            </label>
          )}
          {/* Mounted for the whole recording, so the first question is announced too, and each reminder once. */}
          <p role="status" className="sr-only">{r.status === 'recording' && r.quiet ? t('recordingQuiet.question', { minutes: r.quiet.minutes }) : ''}</p>
          {r.status === 'recording' && r.quiet && <QuietQuestion />}
          {r.status === 'recording' && !r.quiet && <NotificationOffer />}
          {r.status === 'recording' && r.suggestion && <LanguageSuggestion />}
          {r.languageError && <p role="alert" style={{ ...line, color: 'var(--color-warning)' }}>{r.languageError}</p>}
          {!onMeetings && <Link to="/meetings" className="gtd-link" style={{ fontSize: 'var(--text-xs)' }}>{t('recordingBanner.openMeetingsForTheTranscript')}</Link>}
          {r.lost.map((text) => <p key={text} role="alert" style={{ ...line, color: 'var(--color-warning)' }}>{text}</p>)}
          {r.warning && <p role="alert" style={{ ...line, color: 'var(--color-warning)' }}>{r.warning}</p>}
          <div style={{ display: 'flex', gap: 8 }}>
            {r.status === 'recording' && <Button id={QUIET_STOP_ID} size="sm" variant="primary" onClick={() => void r.stop()}>{t('recordingBanner.stopAndSave')}</Button>}
            {choice === 'stop-trying' && (
              <Button size="sm" variant="primary"
                onClick={async () => { if (await confirm({ title: t('recordingBanner.finishWithSavedTitle'), message: t('recordingBanner.finishWithSavedMessage', { saved: duration(r.saved, t('recordingBanner.lessThanASecond')), unsent: duration(r.unsent, t('recordingBanner.lessThanASecond')) }), confirmLabel: t('recordingBanner.finishWithSavedConfirm'), tone: 'danger' })) r.finishWithSaved(); }}>
                {t('recordingBanner.stopTrying')}
              </Button>
            )}
            {choice === 'keep-trying' && <Button size="sm" variant="primary" onClick={r.retryNow}>{t('recordingBanner.keepTrying')}</Button>}
            <Button size="sm" variant="ghost" onClick={() => void askDiscard()}>{choice === 'keep-trying' ? t('recordingBanner.discardRecording') : t('recordingBanner.discard')}</Button>
          </div>
        </>
      )}
      {r.status === 'failed' && (
        <>
          <Notice tone="critical" title={t('recordingBanner.theRecordingStopped')}>{r.error}</Notice>
          <div><Button size="sm" variant="ghost" onClick={r.dismiss}>{t('recordingBanner.ok')}</Button></div>
        </>
      )}
    </div>
  );
}
