import { useLanguage } from '@/i18n/LanguageProvider';
import React from 'react';
import Card from '@/components/common/Card';
import IconButton, { icons } from '@/components/common/IconButton';
import Notice from '@/components/common/Notice';
import { useTranscriptText } from '@/hooks/useTranscriptText';
import { apiPut } from '@/utils/api';
import { MovedLineMark, SpeakerLabel, SpeakerNamingPanel, SpeakerNamingProvider, useLineMoves, useNamingTranscript } from './SpeakerNaming';
import { clockLine, transcriptParts, type Readable } from '@/utils/transcriptReading';
import { namingSourceKey } from '@/utils/speakerLabels';
import { applyLineMoves, type LineRef } from '@/utils/lineMoves';
import type { MeetingParticipant, SpeakerName } from '@/types';

/** A meeting's transcript, read here on the page. Give each transcript its own `key`: what is shown is always of this one. */
export function TranscriptReader({ meetingId, title, transcript, onClose, canName, onNamed, participants = [] }: {
  meetingId: string; title: string; transcript: Readable; onClose: () => void;
  /** Who was expected at the meeting: offered first when naming a speaker. */
  participants?: MeetingParticipant[];
  /** The speakers can be named: a final transcript of a meeting no digest holds yet. */
  canName: boolean;
  onNamed: () => void;
}) {
  const { t } = useLanguage();
  const url = `/api/meeting-queue/${meetingId}/transcripts/${encodeURIComponent(transcript.name)}`;
  // Errors show in the naming row, next to the speaker.
  const name = async (label: string, person: Omit<SpeakerName, 'label'> | null) => {
    await apiPut(`/api/meeting-queue/${meetingId}/recordings/${encodeURIComponent(transcript.file)}/speakers`, { transcript_sha256: transcript.sha256, names: { [label]: person } });
  };
  const moveLine = async (part: LineRef, to: string) => {
    await apiPut(`/api/meeting-queue/${meetingId}/recordings/${encodeURIComponent(transcript.file)}/lines`, { transcript_sha256: transcript.sha256, part, to });
  };
  // Names are saved for the transcript with this hash: the naming checks the text has it, and names only its labels.
  const source = { kind: 'queue' as const, meeting: meetingId, file: transcript.file, transcript_sha256: transcript.sha256 };
  const lines = <TranscriptLines url={url} names={transcript.names} />;

  return (
    <Card
      title={title}
      description={<span role="status">{transcript.file}: {transcript.final ? 'transcript' : t('transcriptReader.liveTranscriptShownUntilThe')}</span>}
      actions={<>
        <a href={url} target="_blank" rel="noreferrer" className="gtd-btn gtd-btn--ghost gtd-btn--sm">{t('meetingText.openAsAFile')}</a>
        <IconButton label={t('transcriptReader.closeTheTranscript')} icon={icons.close} onClick={onClose} />
      </>}
    >
      {/* A live draft is only read: names are saved for a final transcript. */}
      {transcript.final ? (
        <SpeakerNamingProvider key={namingSourceKey(source)} source={source} transcriptUrl={url}
          audioUrl={`/api/meetings/${encodeURIComponent(meetingId)}/audio/${encodeURIComponent(transcript.file)}`}
          hint={canName ? t('transcriptReader.nameWhoSpokeOrLeave') : undefined}
          names={transcript.names} suggestions={transcript.suggestions ?? []} rememberable={transcript.rememberable ?? []}
          modelSha={transcript.modelSha ?? null} participants={participants} editable={canName} onName={name}
          moves={transcript.moves ?? []} onMoveLine={moveLine} onChanged={onNamed}>
          <div className="gtd-stack" style={{ gap: 'var(--space-3)' }}>
            <div><SpeakerNamingPanel foldWhenReadable /></div>
            {lines}
          </div>
        </SpeakerNamingProvider>
      ) : lines}
    </Card>
  );
}

/** The lines of the transcript: the text the naming read and checked when there is one, else read here. */
function TranscriptLines({ url, names }: { url: string; names: SpeakerName[] }) {
  const { t } = useLanguage();
  const shared = useNamingTranscript(url);
  const own = useTranscriptText(shared ? undefined : url, null, (status) => t('transcriptReader.theTranscriptCouldNotBe', { status }));
  const { loaded: read, error } = shared ?? own;
  const lines = useLineMoves();
  const parts = React.useMemo(() => {
    const found = read ? transcriptParts(read.text) : undefined;
    // Only on the text the naming read and checked: moves are bound to that very transcript.
    return found ? (shared ? lines.apply(found) : applyLineMoves(found)) : found;
  }, [read, lines, shared]);
  const nameOf = (label: string) => names.find((n) => n.label === label);
  return (
    <>
      {error && <Notice tone="critical">{error}</Notice>}
      <div aria-label={t('transcriptReader.transcript')} tabIndex={0} className="gtd-reading-box">
        {!read && !error && <span style={{ color: 'var(--color-text-muted)' }}>{t('meetingText.readingTheTranscript')}</span>}
        {parts?.length === 0 && <span style={{ color: 'var(--color-text-muted)' }}>{t('meetingText.noSpeechWasFound')}</span>}
        {read && !parts && <pre style={{ margin: 0, whiteSpace: 'pre-wrap', font: 'inherit' }}>{read.text}</pre>}
        {parts?.map((p) => (
          <p key={p.index}>
            <span className="mono" style={{ fontSize: 'var(--text-xs)', color: 'var(--color-text-muted)', marginRight: 'var(--space-2)' }}>{clockLine(p.time)}</span>
            {p.speaker && <SpeakerLabel label={p.speaker} name={nameOf(p.speaker)?.name} line={p} />}
            <MovedLineMark line={p} />
            {p.text}
          </p>
        ))}
      </div>
    </>
  );
}
