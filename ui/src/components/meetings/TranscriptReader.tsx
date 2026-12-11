import { useLanguage } from '@/i18n/LanguageProvider';
import React from 'react';
import Card from '@/components/common/Card';
import IconButton, { icons } from '@/components/common/IconButton';
import Notice from '@/components/common/Notice';
import { apiPut } from '@/utils/api';
import { SpeakerLabel, SpeakerNamingPanel, SpeakerNamingProvider } from './SpeakerNaming';
import { clockLine, transcriptParts, type Readable, type TranscriptPart } from '@/utils/transcriptReading';
import { namingSourceKey } from '@/utils/speakerLabels';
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
  const [loaded, setLoaded] = React.useState<{ text: string; parts: TranscriptPart[] | null } | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  React.useEffect(() => {
    const abort = new AbortController();
    fetch(url, { signal: abort.signal })
      .then((res) => { if (!res.ok) throw new Error(t('transcriptReader.theTranscriptCouldNotBe', { status: res.status })); return res.text(); })
      .then((text) => { if (!abort.signal.aborted) setLoaded({ text, parts: transcriptParts(text) }); })
      .catch((err: Error) => { if (!abort.signal.aborted) setError(err.message); });
    return () => abort.abort();
  }, [url, transcript.sha256]);

  const nameOf = (label: string) => transcript.names.find((n) => n.label === label);
  // Errors show in the naming row, next to the speaker.
  const name = async (label: string, person: Omit<SpeakerName, 'label'> | null) => {
    await apiPut(`/api/meeting-queue/${meetingId}/recordings/${encodeURIComponent(transcript.file)}/speakers`, { transcript_sha256: transcript.sha256, names: { [label]: person } });
  };
  // Names are saved for the transcript with this hash: the naming checks the text has it, and names only its labels.
  const source = { kind: 'queue' as const, meeting: meetingId, file: transcript.file, transcript_sha256: transcript.sha256 };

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
      <SpeakerNamingProvider key={namingSourceKey(source)} source={source} transcriptUrl={url}
        hint={canName ? t('transcriptReader.nameWhoSpokeOrLeave') : undefined}
        names={transcript.names} suggestions={transcript.suggestions ?? []} rememberable={transcript.rememberable ?? []}
        modelSha={transcript.modelSha ?? null} participants={participants} editable={canName && transcript.final} onName={name} onChanged={onNamed}>
        <div className="gtd-stack" style={{ gap: 'var(--space-3)' }}>
          {transcript.final && <div><SpeakerNamingPanel foldWhenReadable /></div>}
          {error && <Notice tone="critical">{error}</Notice>}
          <div aria-label={t('transcriptReader.transcript')} tabIndex={0} className="gtd-reading-box">
            {!loaded && !error && <span style={{ color: 'var(--color-text-muted)' }}>{t('meetingText.readingTheTranscript')}</span>}
            {loaded?.parts?.length === 0 && <span style={{ color: 'var(--color-text-muted)' }}>{t('meetingText.noSpeechWasFound')}</span>}
            {loaded && !loaded.parts && <pre style={{ margin: 0, whiteSpace: 'pre-wrap', font: 'inherit' }}>{loaded.text}</pre>}
            {loaded?.parts?.map((p, i) => (
              <p key={i}>
                <span className="mono" style={{ fontSize: 'var(--text-xs)', color: 'var(--color-text-muted)', marginRight: 'var(--space-2)' }}>{clockLine(p.time)}</span>
                {p.speaker && <SpeakerLabel label={p.speaker} name={nameOf(p.speaker)?.name} />}
                {p.text}
              </p>
            ))}
          </div>
        </div>
      </SpeakerNamingProvider>
    </Card>
  );
}
