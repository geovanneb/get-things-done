import { serverText } from '@/i18n/serverText';
import { useLanguage } from '@/i18n/LanguageProvider';
import { rich } from '@/i18n/rich';
import React from 'react';
import Notice from '@/components/common/Notice';
import { useConfirm } from '@/components/common/ConfirmDialog';
import Button from '@/components/common/Button';
import { useRecorder } from '@/components/recording/RecordingProvider';
import { apiDelete, apiPost } from '@/utils/api';
import { formatRelativeTime } from '@/utils/format';
import { missingModel, recordingElsewhere, recordingModel, switchModel } from '@/utils/meetingQueue';
import { readKey } from '@/utils/transcriptReading';
import { duration as minutes, transcriptionView } from '@/utils/transcriptionProgress';
import { TranscriptionBar } from '@/components/meetings/TranscriptionBar';
import type { MeetingDigest, QueuedMeeting, RecordingState, TranscriptionProgress } from '@/types';

/** One recording of a queued meeting: where its transcription stands, and what can be done about it. */
function RecordingLine({ meeting, file, state, progress, disabled, installed, speeds, names, chosen, runnable, onAction, onRead }: {
  meeting: QueuedMeeting; file: string; state: RecordingState; progress: TranscriptionProgress | null; disabled: boolean; installed: string[] | null; speeds: Record<string, number>;
  /** Model names by id, and the model chosen in Settings now. */
  names: Record<string, string>; chosen: string | null;
  /** The model each model really runs as here: a GPU model not verified here runs as its CPU counterpart. */
  runnable: Record<string, string>;
  onAction: (action: 'stop' | 'retry' | 'accept' | 'use-live', message: string, body?: Record<string, string>, stopFirst?: boolean) => void;
  /** Opens that very transcript (by its file name) to read. */
  onRead: (file: string) => void;
}) {
  const { t } = useLanguage();
  const confirm = useConfirm();
  let text: string;
  let tone = 'var(--color-text-muted)';
  const name = (id: string) => names[id] ?? id;
  // The model this recording will really be transcribed with, which is what it waits for.
  // An upload has no target of its own: like the server's worker, it waits for the model chosen in Settings.
  const target = recordingModel(state, runnable, chosen);
  // Fixed to a model that is not downloaded: it can switch to the one chosen now, when that one is.
  const missing = missingModel(state, installed, runnable, chosen) !== null;
  // Only a model the server would take for it (see switchModel).
  const switchTo = switchModel(state, installed, runnable, chosen);
  // The same wording as the Meetings list (see transcriptionProgress.ts).
  const view = state.status === 'running' ? transcriptionView(progress, Date.now()) : null;
  if (view) {
    text = view.line;
  } else if (missing) {
    text = t('queuedMeetingActions.waitsForWhichIsNot', { name: name(target!), value: switchTo ? t('queuedMeetingActions.orUse', { name: name(switchTo) }) : '' });
    tone = 'var(--color-warning)';
  } else if (state.status === 'pending') text = t('queuedMeetingActions.waitsForTranscriptionOneRecording');
  else if (state.status === 'stopped') { text = t('queuedMeetingActions.stoppedTheMeetingWaitsUntil'); tone = 'var(--color-warning)'; }
  else if (state.status === 'failed') { text = t('queuedMeetingActions.failed', { error: serverText(state.error) ?? t('queuedMeetingActions.unknownError') }); tone = 'var(--color-critical)'; }
  else if (state.accepted) text = t('queuedMeetingActions.partialTranscriptUsedAsIt');
  else { text = t('queuedMeetingActions.partialTranscriptUseItAs', { value: state.error ? ` (${serverText(state.error)})` : '' }); tone = 'var(--color-warning)'; }
  // A live transcript waits as a draft while the chosen model makes a more accurate one.
  const draft = state.draft;
  if (draft) {
    const accurate = state.status === 'running' ? (view?.draft ?? t('meetingToasts.beingMadePlain'))
      : state.status === 'pending' ? (missing ? t('queuedMeetingActions.waitsForWhichIsNot2', { name: name(target!) }) : t('queuedMeetingActions.waitsItsTurn'))
        : state.status === 'stopped' ? t('meetingToasts.draftStopped')
          : state.status === 'failed' ? t('queuedMeetingActions.failed2', { error: serverText(state.error) ?? t('queuedMeetingActions.unknownError') })
            : t('meetingToasts.draftPartial');
    // From Test speed, when the model was tested; a model that has not been gives no estimate.
    const speed = target ? speeds[target] : undefined;
    const estimate = speed && state.status === 'pending' && tone !== 'var(--color-warning)' ? t('queuedMeetingActions.aboutOfWork', { minutes: minutes(draft.seconds / speed) }) : '';
    text = t('queuedMeetingActions.liveTranscriptReadyTheMore', { value: target ? ` (${name(target)})` : '', accurate, estimate });
  }
  return (
    <div style={{ flexBasis: '100%', display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 'var(--space-2)', fontSize: 'var(--text-xs)' }}>
      <span className="mono truncate" style={{ color: 'var(--color-text-muted)', maxWidth: '40%' }}>{file}</span>
      <span role="status" style={{ flex: '1 1 200px', minWidth: 0, color: tone }}>{text}</span>
      {view && <TranscriptionBar percent={view.percent} spoken={view.spoken} width={120} />}
      {(state.status === 'running' || state.status === 'pending') && (
        <Button size="sm" variant="ghost" disabled={disabled}
          onClick={async () => {
            if (state.status === 'running' && !(await confirm({ title: t('meetingToasts.stopTitle', { file }), message: t('meetingToasts.stopMessage'), confirmLabel: t('meetingToasts.stopConfirm'), tone: 'danger' }))) return;
            onAction('stop', t('meetingToasts.notTranscribedUntilRetry', { file }), state.generation ? { generation: state.generation } : undefined);
          }}>{t('meetingVersions.stop')}</Button>
      )}
      {switchTo && (
        <Button size="sm" variant="ghost" disabled={disabled}
          onClick={() => onAction('retry', t('meetingToasts.transcribedWith', { file, model: name(switchTo) }), { model: switchTo })}>{rich(t, 'queuedMeetingActions.use', { name: name(switchTo) })}</Button>
      )}
      {draft && (
        <Button size="sm" variant="ghost" onClick={() => onRead(readKey(file, state, 'draft'))}>{t('queuedMeetingActions.readIt')}</Button>
      )}
      {draft && (
        <Button size="sm" variant="ghost" disabled={disabled}
          onClick={async () => {
            const running = state.status === 'running';
            if (running && !(await confirm({ title: t('meetingToasts.useLiveTitle'), message: t('meetingToasts.useLiveMessage'), confirmLabel: t('queuedMeetingActions.useTheLiveTranscript') }))) return;
            onAction('use-live', t('meetingToasts.usesLive', { title: meeting.title }), { draft_sha256: draft.transcript_sha256, ...(state.generation ? { generation: state.generation } : {}) }, running);
          }}>{t('queuedMeetingActions.useTheLiveTranscript')}</Button>
      )}
      {state.status === 'partial' && state.transcript && (
        <Button size="sm" variant="ghost" onClick={() => onRead(readKey(file, state, 'final'))}>{draft ? t('queuedMeetingActions.readPartial') : t('queuedMeetingActions.readIt')}</Button>
      )}
      {state.status === 'partial' && !state.accepted && (
        <Button size="sm" variant="ghost" disabled={disabled}
          onClick={() => onAction('accept', t('meetingToasts.partialAccepted', { title: meeting.title }))}>{t('queuedMeetingActions.useThisTranscript')}</Button>
      )}
      {(state.status === 'stopped' || state.status === 'failed' || (state.status === 'partial' && !state.accepted)) && (
        <Button size="sm" variant="ghost" disabled={disabled}
          onClick={() => onAction('retry', t('meetingToasts.waitsAgain', { file }))}>{t('retry')}</Button>
      )}
    </div>
  );
}


/**
 * What can be done about one queued meeting: the same actions the queue list had, one meeting at a time. Recording
 * interrupted (finish it), on hold (queue it again), each recording's transcription (stop, try again, use the live or
 * partial transcript), and removing it from the queue.
 */
export function QueuedMeetingActions({ meeting: m, job, onChanged, onRead, onRemoved }: {
  meeting: QueuedMeeting; job: MeetingDigest; onChanged: () => void; /** Opens that very transcript (by its file name) to read. */ onRead: (file: string) => void; onRemoved: () => void;
}) {
  const { t } = useLanguage();
  const recorder = useRecorder();
  const confirm = useConfirm();
  const [busy, setBusy] = React.useState<string | null>(null);
  const [notice, setNotice] = React.useState<{ text: string; error?: boolean } | null>(null);
  const act = async (kind: string, fn: () => Promise<string | void>) => {
    setBusy(kind);
    setNotice(null);
    try {
      const text = await fn();
      if (text) setNotice({ text });
      onChanged();
    } catch (err) {
      setNotice({ text: (err as Error).message, error: true });
      // Refused because things changed meanwhile: show them as they are now.
      onChanged();
    } finally {
      setBusy(null);
    }
  };
  const here = recorder.active && recorder.meetingId === m.id;
  const line = { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 'var(--space-2)', fontSize: 'var(--text-xs)' } as const;

  return (
    <div className="gtd-stack" style={{ gap: 'var(--space-3)' }}>
      {m.status === 'draft' && <Notice tone="warning" title={t('queuedMeetingActions.notQueuedYet')}>{t('queuedMeetingActions.itsFilesAreUploadingOr')}</Notice>}
      {m.live && !here && (
        <div style={line}>
          <span role="status" style={{ flex: '1 1 200px', minWidth: 0, color: 'var(--color-warning)' }}>
            {m.live.state === 'damaged' ? t('queuedMeetingActions.itsRecordCannotBeRead')
              : recordingElsewhere(m) ? t('queuedMeetingActions.beingRecordedInAnotherPage')
              : t('queuedMeetingActions.savedItStaysUntilYou', { minutes: minutes(m.live.saved_bytes / 32_000), value: m.live.last_block_at ? t('queuedMeetingActions.lastAudio', { last_block_at: formatRelativeTime(m.live.last_block_at) }) : '' })}
          </span>
          {m.live.state !== 'damaged' && (
            <Button size="sm" variant="secondary" disabled={busy !== null}
              onClick={async () => {
                if (!(await confirm({ title: t('meetingToasts.finishTitle', { title: m.title }), message: t('meetingToasts.finishMessage'), confirmLabel: t('queuedMeetingActions.finishRecording') }))) return;
                void act('finish', async () => {
                  await apiPost(`/api/meeting-queue/${m.id}/recording/finish`, { recover: true, generation: m.live!.generation, queue: true });
                  return t('meetingToasts.savedWaits', { title: m.title });
                });
              }}>{t('queuedMeetingActions.finishRecording')}</Button>
          )}
        </div>
      )}
      {m.held && !m.in_digest && (
        <div style={line}>
          <span style={{ flex: '1 1 200px', color: 'var(--color-warning)' }}>{rich(t, 'queuedMeetingActions.onHold', { held: m.held })}</span>
          <Button size="sm" variant="secondary" disabled={busy !== null}
            onClick={() => act('queue', async () => { await apiPost(`/api/meeting-queue/${m.id}/queue`); return t('meetingToasts.queuedAgain', { title: m.title }); })}>
            {t('queuedMeetingActions.queueAgain')}
          </Button>
        </div>
      )}
      <ul aria-label={t('queuedMeetingActions.filesOfThisMeeting')} className="gtd-list" style={{ border: '1px solid var(--color-border)', borderRadius: 'var(--radius-md)' }}>
        {m.files.map((f) => (
          <li key={f.name} className="gtd-list__row" style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 'var(--space-2)', fontSize: 'var(--text-sm)' }}>
            <span className="mono truncate" style={{ flex: '1 1 200px', minWidth: 0 }}>{f.name}</span>
            <span style={{ fontSize: 'var(--text-xs)', color: 'var(--color-text-muted)' }}>{f.recording ? t('queuedMeetingActions.recording') : t('queuedMeetingActions.file')}</span>
            {f.recording?.status === 'done' && f.recording.transcript && (
              <div style={{ ...line, flexBasis: '100%', color: 'var(--color-text-secondary)' }}>
                {f.recording.accepted_live ? t('meetingToasts.transcriptReadyLive') : t('meetingToasts.transcriptReadyDot')}
                <Button size="sm" variant="ghost" onClick={() => onRead(readKey(f.name, f.recording, 'final'))}>{t('queuedMeetingActions.readIt')}</Button>
              </div>
            )}
            {m.status === 'queued' && f.recording && f.recording.status !== 'done' && (
              <RecordingLine meeting={m} file={f.name} state={f.recording} onRead={onRead}
                progress={job.transcription?.meeting === m.id && job.transcription.file === f.name ? job.transcription : null}
                installed={job.installed_models} speeds={job.model_speeds} names={job.model_names ?? {}} chosen={job.chosen_model ?? null} runnable={job.runnable_models ?? {}}
                disabled={busy !== null || m.in_digest}
                onAction={(action, message, body, stopFirst) => act(`${action}-${f.name}`, async () => {
                  const base = `/api/meeting-queue/${m.id}/recordings/${encodeURIComponent(f.name)}`;
                  // Stop exactly the job the page showed, then use the draft it showed.
                  if (stopFirst) await apiPost(`${base}/stop`, { generation: body?.['generation'] });
                  await apiPost(`${base}/${action}`, body);
                  return message;
                })} />
            )}
          </li>
        ))}
        {m.files.length === 0 && <li className="gtd-list__row" style={{ fontSize: 'var(--text-sm)', color: 'var(--color-text-muted)' }}>{t('updateDetail.noFilesYet')}</li>}
      </ul>
      {notice && <Notice tone={notice.error ? 'critical' : 'success'}>{notice.text}</Notice>}
      <div>
        <Button size="sm" variant="danger" disabled={busy !== null || m.in_digest}
          title={m.in_digest ? t('queuedMeetingActions.aDigestIsBeingMade') : undefined}
          onClick={async () => {
            const ok = await confirm({ title: t('meetingToasts.removeTitle', { title: m.title }), message: t('meetingToasts.removeMessage', { date: m.meeting_date }), confirmLabel: t('meetingToasts.removeConfirm'), tone: 'danger' });
            if (!ok) return;
            void act('remove', async () => { await apiDelete(`/api/meeting-queue/${m.id}`); onRemoved(); });
          }}>{t('queuedMeetingActions.removeFromTheQueue')}</Button>
      </div>
    </div>
  );
}
