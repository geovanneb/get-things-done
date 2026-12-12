import { useLanguage } from '@/i18n/LanguageProvider';
import { rich } from '@/i18n/rich';
import React from 'react';
import Button from '@/components/common/Button';
import Notice from '@/components/common/Notice';
import LoadingSpinner from '@/components/common/LoadingSpinner';
import { SearchInput } from '@/components/common/Input';
import { copyText } from '@/components/context-updates/shared';
import { MovedLineMark, SpeakerLabel, useLineMoves, useNamingTranscript } from './SpeakerNaming';
import { useTranscriptText } from '@/hooks/useTranscriptText';
import { clockLine, transcriptTurns } from '@/utils/transcriptReading';
import { applyLineMoves, type MovedPart } from '@/utils/lineMoves';
import type { TranscriptPart } from '@/utils/transcriptReading';

/** `00:12:30` in seconds. */
const secondsOf = (time: string) => time.split(':').reduce((total, part) => total * 60 + Number(part), 0);

/**
 * One transcript or set of notes of a meeting, read in place: the turns of a transcript with their time and speaker,
 * or the text as it is. Give it a `key` per file, so what is shown is always of that file. Read-only, apart from the
 * speaker labels: inside a `SpeakerNamingProvider` for this very transcript, a label that can be named there is a button
 * that names that speaker (see `SpeakerLabel`).
 *
 * With `audio` (the recording the transcript was made from, while it is kept), a player is shown above the text, each
 * time plays the recording from there, and the turn being heard is marked.
 */
export function MeetingText({ url, names = {}, audio, initialFind = '' }: {
  url: string; names?: Record<string, string>; audio?: { url: string; label: string };
  /** Words to find when it opens: the search the meeting was found with. */
  initialFind?: string;
}) {
  const { t } = useLanguage();
  // Inside the naming of this very transcript, the text it read and checked; else read here.
  const shared = useNamingTranscript(url);
  const own = useTranscriptText(shared ? undefined : url, null, (status) => t('meetingText.theTextCouldNotBe', { status }));
  const { loaded: read, error, retry } = shared ?? own;
  // Lines moved to another speaker count under their new speaker, each with its place in the transcript.
  const lines = useLineMoves();
  const loaded = React.useMemo(() => {
    if (!read) return null;
    const turns = transcriptTurns(read.text);
    // Only on the text the naming read and checked: moves are bound to that very transcript.
    return { text: read.text, turns: turns ? (shared ? lines.apply(turns) : applyLineMoves(turns)) : null };
  }, [read, lines, shared]);
  const [find, setFind] = React.useState(initialFind);
  const [copied, setCopied] = React.useState(false);

  const player = React.useRef<HTMLAudioElement>(null);
  const [heard, setHeard] = React.useState<MovedPart<TranscriptPart> | null>(null);
  const [audioError, setAudioError] = React.useState(false);
  const starts = React.useMemo(() => (loaded?.turns ?? []).map((t) => secondsOf(t.time)), [loaded]);
  const follow = () => {
    const now = player.current?.currentTime ?? 0;
    let at = -1;
    for (let i = 0; i < starts.length && starts[i]! <= now; i++) at = i;
    const turn = at >= 0 ? loaded!.turns![at]! : null;
    if (turn !== heard) setHeard(turn);
  };
  const playFrom = (time: string) => {
    const el = player.current;
    if (!el) return;
    el.currentTime = secondsOf(time);
    // Autoplay rules may refuse play(); the player then stays at that time for the user to start.
    void el.play().catch(() => {});
  };
  const playing = Boolean(audio && !audioError);

  const words = find.toLowerCase().split(/\s+/).filter(Boolean);
  const shown = loaded?.turns?.filter((t) => words.every((w) => `${t.speaker ?? ''} ${t.text}`.toLowerCase().includes(w))) ?? null;

  return (
    <div className="gtd-stack" style={{ gap: 'var(--space-3)', minHeight: 0 }}>
      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 'var(--space-2)' }}>
        {loaded?.turns && <SearchInput value={find} onChange={setFind} placeholder={t('meetingText.findInTheTranscript')} size="sm" width={260} />}
        <span style={{ flex: 1 }} />
        <Button size="sm" variant="secondary" disabled={!loaded}
          onClick={async () => { if (loaded && await copyText(loaded.text)) { setCopied(true); setTimeout(() => setCopied(false), 2000); } }}>
          {copied ? t('shared.copied') : loaded?.turns?.some((p) => p.moved) ? t('meetingText.copyOriginalTranscript') : t('meetingText.copyText')}
        </Button>
        <a href={url} target="_blank" rel="noreferrer" className="gtd-btn gtd-btn--ghost gtd-btn--sm">{t('meetingText.openAsAFile')}</a>
      </div>
      {audio && (
        <div className="gtd-stack" style={{ gap: 'var(--space-2)' }}>
          <audio ref={player} controls preload="metadata" src={audio.url} aria-label={audio.label} style={{ width: '100%' }}
            onTimeUpdate={follow} onSeeked={follow} onError={() => setAudioError(true)} />
          {audioError && <Notice tone="warning" title={t('meetingText.theRecordingCouldNotBe')}>{t('meetingText.openItFromTheFiles')}</Notice>}
        </div>
      )}
      {error && <Notice tone="critical" title={t('meetingText.couldNotReadThisFile')} action={<Button size="sm" variant="secondary" onClick={retry}>{t('retry')}</Button>}>{error}</Notice>}
      {!loaded && !error && <LoadingSpinner text={t('meetingText.readingTheTranscript')} />}
      {loaded && (
        <div aria-label={t('meetingText.transcriptText')} tabIndex={0} className="gtd-reading-box">
          {!loaded.turns && <pre style={{ margin: 0, whiteSpace: 'pre-wrap', font: 'inherit' }}>{loaded.text}</pre>}
          {loaded.turns?.length === 0 && <span style={{ color: 'var(--color-text-muted)' }}>{t('meetingText.noSpeechWasFound')}</span>}
          {shown && shown.length === 0 && loaded.turns!.length > 0 && <span style={{ color: 'var(--color-text-muted)' }}>{rich(t, 'meetingText.nothingMatches', { find: find })}</span>}
          {shown?.map((p) => (
            <p key={p.index} className={playing && p === heard ? 'gtd-reading-box__heard' : undefined} aria-current={playing && p === heard ? 'time' : undefined}>
              {playing
                ? <Button size="sm" variant="ghost" className="gtd-reading-box__time" aria-label={t('meetingText.playFrom', { clockLine: clockLine(p.time) })} onClick={() => playFrom(p.time)}>{clockLine(p.time)}</Button>
                : <span className="mono" style={{ fontSize: 'var(--text-xs)', color: 'var(--color-text-muted)', marginRight: 'var(--space-2)' }}>{clockLine(p.time)}</span>}
              {p.speaker && <SpeakerLabel label={p.speaker} name={names[p.speaker]} line={p} />}
              <MovedLineMark line={p} />
              {p.text}
            </p>
          ))}
        </div>
      )}
    </div>
  );
}
