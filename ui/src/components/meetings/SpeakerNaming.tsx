import { serverText } from '@/i18n/serverText';
import { useLanguage } from '@/i18n/LanguageProvider';
import type { Translate } from '../../../../server/src/i18n/messages';
import { rich } from '@/i18n/rich';
import React from 'react';
import Badge from '@/components/common/Badge';
import Button from '@/components/common/Button';
import Input, { Select } from '@/components/common/Input';
import Modal, { FormActions } from '@/components/common/Modal';
import Notice from '@/components/common/Notice';
import SearchSelect from '@/components/common/SearchSelect';
import Popover from '@/components/common/Popover';
import { useApi } from '@/hooks/useApi';
import { useDataVersion } from '@/store';
import { apiPost } from '@/utils/api';
import { speakerChoices } from '@/utils/speakerChoices';
import { compactRowGate, consentStillAllowed, labelTarget, namingLabels, namingSourceKey, type LabelNaming } from '@/utils/speakerLabels';
import { useTranscriptText, type TranscriptText } from '@/hooks/useTranscriptText';
import { transcriptParts } from '@/utils/transcriptReading';
import { applyLineMoves, labelsOfLines, moveLineBody, moveTargets, type LineMoveBody, type MovedPart } from '@/utils/lineMoves';
import {
  consentWording, currentSuggestions, NOT_NAMED, personOf, personOptions, personValue, secondsOfTime, SOMEONE_ELSE, speakerEvidence, speakerRows, speakersSummary, suggestedName,
  type PersonOption, type SpeakerEvidence, type SpeakerRow, personWords, remainingInvitee } from '@/utils/voiceprints';
import type { LineMove, MeetingParticipant, SpeakerName, SpeakerSuggestion, Stakeholder, VoiceSource, Voiceprints } from '@/types';

type Person = Omit<SpeakerName, 'label'>;

/** How long Listen plays of a speaker, from the start of the first thing they said. */
const CLIP_SECONDS = 8;

/** What a source's naming needs: the same for the panel, for a label in the transcript and for a single row. */
export interface SpeakerNamingOptions {
  source: VoiceSource;
  /** The header, when not the usual "Speakers". */
  title?: string;
  /** Shown only while Recognize known voices is on: why voices cannot be remembered here. */
  voiceNote?: React.ReactNode;
  /**
   * The labels to name, as the server lists them for the source. Without, the labels of the transcript at
   * `transcriptUrl`, once its text is verified to be the source's transcript (its hash).
   */
  labels?: string[];
  names: SpeakerName[];
  suggestions?: SpeakerSuggestion[];
  /** Labels with speech of their own, whose voice can be remembered. */
  rememberable?: string[];
  /** The speaker model the suggestions were made with, sent back with Use. */
  modelSha?: string | null;
  /** Who was expected at the meeting: offered first. */
  participants?: MeetingParticipant[];
  editable: boolean;
  /** The transcript as text: each speaker's first words and how often they speak, and the check that it is the source's. */
  transcriptUrl?: string;
  /** The recording, for Listen. */
  audioUrl?: string;
  /** A line under the header: what naming does here. */
  hint?: React.ReactNode;
  onName: (label: string, person: Person | null) => Promise<void>;
  /** Lines of this transcript moved to another speaker. */
  moves?: LineMove[];
  /** Moves one line to another speaker (`to`: a label, or `new`), or back to its own one. Without, lines cannot be moved. */
  onMoveLine?: (move: LineMoveBody) => Promise<void>;
  onChanged: () => void;
}

/** A line of the transcript a label was opened from: what "Only this line" moves. */
export type TranscriptLine = MovedPart<{ time: string; speaker?: string; text: string }>;

/** One owner per source of everything naming holds: the rows, the actions, the error, the clip and a pending consent. */
interface NamingState {
  options: SpeakerNamingOptions;
  rows: SpeakerRow[];
  pending: SpeakerRow[];
  /** The labels of the transcript text, and whether that text is the source's transcript. */
  naming: LabelNaming;
  busy: boolean;
  error: string | null;
  /** Recognize known voices is on. */
  voicesEnabled: boolean;
  /** The transcript at `transcriptUrl`, read once: the reader on the page shows this very response. */
  transcript: TranscriptText & { url: string | undefined };
  /** All a row needs, for `label`. */
  rowProps: (row: SpeakerRow, onRemember?: () => void) => SpeakerRowProps;
  acceptAll: () => void;
  /** The label whose popover is open, the occurrence it was opened from, and its line. */
  opened: { label: string; anchor: HTMLElement; line?: TranscriptLine | undefined } | null;
  /** Adds this source's speech of `label` to the voice already remembered for its person: no consent asked again. */
  add: (label: string) => void;
  openLabel: (label: string, anchor: HTMLElement, line?: TranscriptLine) => void;
  closeLabel: () => void;
  /** Lines can be moved here now: the text shown is the source's, and its names can be written. */
  canMove: boolean;
  /** The moves that count for the text shown: none for a text that is not the source's. */
  moves: LineMove[];
  moveLine: (line: TranscriptLine, to: string) => void;
}

const NamingContext = React.createContext<NamingState | null>(null);

/** What every naming reads the same way: the people, the remembered voices, and one clip playing at a time. */
interface NamingData {
  people: Stakeholder[] | null;
  voices: Voiceprints | null;
  /** The last read of the remembered voices failed: they may have changed, so none is trusted. */
  voicesError: string | null;
  refetchVoices: () => void;
  clip: Clip;
}

const NamingDataContext = React.createContext<NamingData | null>(null);

function useNamingData(): NamingData {
  const peopleVersion = useDataVersion('stakeholders');
  const voicesVersion = useDataVersion('voiceprints');
  const settingsVersion = useDataVersion('transcription');
  const { data: people } = useApi<Stakeholder[]>('/api/stakeholders?type=people', [peopleVersion]);
  const { data: voices, error: voicesError, refetch: refetchVoices } = useApi<Voiceprints>('/api/voiceprints', [voicesVersion, settingsVersion]);
  const clip = useClip();
  return { people, voices, voicesError, refetchVoices, clip };
}

/**
 * For a page that shows many sources' namings at once (a list of voices to remember across meetings): they share one
 * read of the people and the remembered voices, and one clip plays at a time.
 */
export function NamingDataProvider({ children }: { children: React.ReactNode }) {
  return <NamingDataContext.Provider value={useNamingData()}>{children}</NamingDataContext.Provider>;
}

/**
 * The naming of one source (a recording in the queue, a Transcribe again version, or a reviewed meeting's original
 * transcript of one recording) for everything inside: the panel (`SpeakerNamingPanel`) and the speaker labels of the
 * transcript (`SpeakerLabel`), which open a popover with that speaker's row. Both use the same actions, so the
 * stale-write checks, consent and retraction stay one path.
 *
 * Give it `key={namingSourceKey(source)}`: whatever is open, typed, heard or waiting for consent belongs to that one
 * source and must not carry over to another recording or a transcript made again.
 */
export function SpeakerNamingProvider(props: SpeakerNamingOptions & { children: React.ReactNode }) {
  const shared = React.useContext(NamingDataContext);
  return shared ? <NamingCore {...props} data={shared} /> : <OwnNamingData {...props} />;
}

function OwnNamingData(props: SpeakerNamingOptions & { children: React.ReactNode }) {
  return <NamingCore {...props} data={useNamingData()} />;
}

function NamingCore({ children, data, ...options }: SpeakerNamingOptions & { children: React.ReactNode; data: NamingData }) {
  const { t } = useLanguage();
  const { source, names, suggestions: stored = [], rememberable = [], modelSha = null, participants = [], editable, transcriptUrl, audioUrl, onName, onMoveLine, onChanged } = options;
  const storedMoves = options.moves;
  const { people, voices, voicesError, refetchVoices } = data;
  // Known only from a read that succeeded: after a failed refresh the voices may have changed, so none is suggested.
  const prints = voicesError ? undefined : voices?.prints;
  const read = useTranscriptText(transcriptUrl, source.transcript_sha256, (status) => t('meetingText.theTextCouldNotBe', { status }));
  const text = React.useMemo(() => {
    const verified = Boolean(read.loaded?.verified);
    // Moved lines count only on the verified transcript: they are bound to its hash.
    const parts = applyLineMoves(read.loaded ? transcriptParts(read.loaded.text) ?? [] : [], verified ? storedMoves ?? [] : []);
    // First words and where to listen only from the verified transcript: never quotes of another text.
    return { verified, labels: labelsOfLines(parts), evidence: verified ? speakerEvidence(parts) : new Map<string, SpeakerEvidence>() };
  }, [read.loaded, storedMoves]);
  const [error, setError] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState(false);
  const [asking, setAsking] = React.useState<SpeakerRow | null>(null);
  const [opened, setOpened] = React.useState<{ label: string; anchor: HTMLElement; line?: TranscriptLine | undefined } | null>(null);
  // Where focus goes once the consent dialog closes: the label it was asked from, when it was.
  const consentReturn = React.useRef<HTMLElement | null>(null);
  // One clip at a time, across every naming that shares the data: keyed by the source and the speaker.
  const clipKey = (label: string) => `${namingSourceKey(source)}|${label}`;

  // A voice forgotten meanwhile (here, in Settings or on a stakeholder) suggests no one any more.
  const suggestions = currentSuggestions(stored, prints);
  const labels = namingLabels(options.labels, text.labels, text.verified);
  const rows = speakerRows({ labels, names, suggestions: stored, rememberable, people: people ?? [], prints, enabled: Boolean(voices?.enabled) && editable });
  const choices = speakerChoices(participants, people ?? []);
  const expected = new Set(participants.map((p) => p.ref ?? `name:${p.name.toLowerCase()}`));
  const pending = rows.filter((r) => !r.named && r.suggestion);
  // Who is left of the people this meeting expected: a hint for the one speaker still unnamed, hidden once dismissed.
  // Only once the stakeholders are known (a voice suggestion shows only then), and never for a label a voice suggests.
  const [dismissedHint, setDismissedHint] = React.useState<string | null>(null);
  const left = editable && people ? remainingInvitee({ rows, participants, suggested: suggestions.map((s) => s.label) }) : null;
  // Scoped to this transcript: another recording or version with the same label and person keeps its hint.
  const hintKey = (h: NonNullable<typeof left>) => JSON.stringify([source, h.label, h.person.ref ?? h.person.name]);
  const invitee = left && dismissedHint !== hintKey(left) ? left : null;

  const run = async (what: () => Promise<unknown>) => {
    setError(null);
    setBusy(true);
    try {
      await what();
      onChanged();
      refetchVoices();
    } catch (err) {
      // Fixed server text (why a voice cannot be remembered yet) in the interface language.
      setError(serverText((err as Error).message));
      // A refused click was often made on a stale page: show what stands now.
      onChanged();
    } finally {
      setBusy(false);
    }
  };
  const use = (row: SpeakerRow) => apiPost('/api/voiceprints/suggestions/use', { source, label: row.label, ref: row.suggestion!.ref, model_sha256: modelSha });
  const closeConsent = () => {
    setAsking(null);
    const back = consentReturn.current;
    consentReturn.current = null;
    // After the dialog has gone and given focus back to what is left of the popover: the label it was asked from.
    if (back) window.setTimeout(() => { if (document.contains(back)) back.focus(); }, 0);
  };

  const state: NamingState = {
    options, rows, pending, busy, error, opened, voicesEnabled: Boolean(voices?.enabled), transcript: { ...read, url: transcriptUrl },
    naming: { labels, editable, verified: text.verified },
    rowProps: (row, onRemember) => ({
      row, evidence: text.evidence.get(row.label), editable, busy,
      invitee: invitee?.label === row.label ? invitee.person : null,
      onUseInvitee: () => invitee && void run(() => onName(row.label, invitee.person)),
      onDismissInvitee: () => invitee && setDismissedHint(hintKey(invitee)),
      options: personOptions({ label: row.label, choices, expected, names }),
      listening: data.clip.playing === clipKey(row.label), canListen: Boolean(audioUrl),
      onListen: (at) => { if (audioUrl) data.clip.toggle(clipKey(row.label), at, audioUrl); },
      onPick: (person) => void run(() => onName(row.label, person)),
      onPickValue: (value) => personOf(value, choices, names),
      onUse: () => void run(() => use(row)),
      onDismiss: () => void run(() => apiPost('/api/voiceprints/suggestions/dismiss', { source, label: row.label, ref: row.suggestion?.ref, model_sha256: modelSha })),
      onRemember: () => { setError(null); onRemember?.(); setAsking(row); },
    }),
    acceptAll: () => void run(async () => { for (const row of pending) await use(row); }),
    add: (label) => void run(() => apiPost('/api/voiceprints', { source, label })),
    openLabel: (label, anchor, line) => setOpened((o) => (o?.label === label && o.anchor === anchor ? null : { label, anchor, line })),
    closeLabel: () => setOpened(null),
    canMove: Boolean(onMoveLine) && editable && text.verified,
    moves: text.verified ? storedMoves ?? [] : [],
    moveLine: (line, to) => { if (onMoveLine) void run(async () => { await onMoveLine(moveLineBody(line, to, storedMoves ?? [])); setOpened(null); }); },
  };

  const openRow = opened ? rows.find((r) => r.label === opened.label) : undefined;
  // A consent is for the person shown and while this speaker's voice may still be remembered here: a refresh that puts
  // the meeting in a digest, turns recognition off or names someone else dismisses it, and nothing is sent.
  const consentAllowed = Boolean(asking && voices && consentStillAllowed(asking, rows));
  React.useEffect(() => { if (asking && voices && !consentAllowed) closeConsent(); });
  return (
    <NamingContext.Provider value={state}>
      {children}
      {opened && openRow && (
        <Popover anchor={opened.anchor} title={t('speakerNaming.whoIsThisSpeaker', { label: openRow.label })} onClose={state.closeLabel}>
          <div className="gtd-stack" style={{ gap: 'var(--space-3)' }}>
            {error && <Notice tone="critical" title={t('speakerNaming.thatDidNotWork')}>{error}</Notice>}
            <SpeakerRowControls {...state.rowProps(openRow, () => {
              // Only one dialog holds the focus: the popover closes, the consent dialog opens, and focus comes back
              // to the label it was opened from.
              consentReturn.current = opened.anchor;
              setOpened(null);
            })} layout="stacked" />
            {state.canMove && opened.line?.speaker && (
              <MoveLineControl line={opened.line} labels={labels} names={names} busy={busy} onMove={(to) => state.moveLine(opened.line!, to)} />
            )}
          </div>
        </Popover>
      )}
      {asking && voices && consentAllowed && (
        <RememberVoiceDialog error={error} row={asking} evidence={text.evidence.get(asking.label)} consentText={voices.consent_text} consentVersion={voices.consent_version} busy={busy} minSeconds={voices.min_seconds}
          onCancel={closeConsent}
          onConfirm={() => { if (consentStillAllowed(asking, rows)) void run(async () => { await apiPost('/api/voiceprints', { source, label: asking.label, consent: true, consent_ref: asking.named!.ref }); closeConsent(); }); }} />
      )}
    </NamingContext.Provider>
  );
}

/**
 * The speakers of one transcript, one row each: who it is (a picker, expected people first), what they first said and
 * a short clip to listen to, a "Sounds like" suggestion from remembered voices with Use and Not them, and Remember
 * voice, which asks for that person's consent first. Everything about a speaker stays in its own row, so with many
 * people it is always clear which suggestion or action belongs to whom. Used for a recording in the queue, for a
 * Transcribe again version of a kept meeting and for a reviewed meeting's original transcript; `source` says which.
 *
 * Inside a `SpeakerNamingProvider` it shows that provider's source. It is open, above the transcript, while a speaker
 * can still be named (or a suggestion waits), so the speakers are named in one place without scrolling; once it opened
 * that way it stays open until it is hidden, so naming the last speaker does not take away its Remember voice. A
 * meeting whose speakers are all named starts folded. With `nameableBelow` (the transcript under it can be named line
 * by line too), it says so.
 */
export function SpeakerNamingPanel({ nameableBelow = false }: { nameableBelow?: boolean }) {
  const { t } = useLanguage();
  const state = React.useContext(NamingContext);
  const [open, setOpen] = React.useState<boolean | null>(null);
  const wanted = Boolean(state?.options.editable && (state.rows.some((r) => !r.named) || state.pending.length > 0));
  const [stays, setStays] = React.useState(false);
  React.useEffect(() => { if (wanted) setStays(true); }, [wanted]);
  if (!state) return null;
  const { options: { title, hint, voiceNote, editable }, rows, pending, busy, error } = state;
  if (rows.length === 0) return null;
  const readable = nameableBelow && editable && state.naming.verified;
  const expanded = open ?? (wanted || stays);
  return (
    <section aria-label={title ?? t('updateDetail.speakers2')} className="gtd-stack" style={{ gap: 'var(--space-2)' }}>
      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 'var(--space-2)' }}>
        <span style={{ fontWeight: 600, fontSize: 'var(--text-sm)' }}>{title ?? t('updateDetail.speakers2')}</span>
        <span role="status" style={{ flex: '1 1 200px', fontSize: 'var(--text-sm)', color: 'var(--color-text-secondary)' }}>{speakersSummary(rows)}</span>
        {editable && expanded && pending.length > 1 && (
          <Button size="sm" variant="secondary" disabled={busy} onClick={state.acceptAll}>{rich(t, 'speakerNaming.useAllSuggestions', { length: pending.length })}</Button>
        )}
        <Button size="sm" variant="ghost" aria-expanded={expanded} onClick={() => setOpen(!expanded)}>{expanded ? t('speakerNaming.hideSpeakers') : editable ? t('speakerNaming.editSpeakers') : t('speakerNaming.showSpeakers')}</Button>
      </div>
      {readable && <p style={{ margin: 0, fontSize: 'var(--text-xs)', color: 'var(--color-text-muted)' }}>{t('speakerNaming.selectASpeakerInThe')}</p>}
      {hint && expanded && <p style={{ margin: 0, fontSize: 'var(--text-xs)', color: 'var(--color-text-muted)' }}>{hint}</p>}
      {voiceNote && expanded && editable && state.voicesEnabled && <p style={{ margin: 0, fontSize: 'var(--text-xs)', color: 'var(--color-text-muted)' }}>{voiceNote}</p>}
      {error && !state.opened && <Notice tone="critical" title={t('speakerNaming.thatDidNotWork')}>{error}</Notice>}
      {expanded && (
        <ul className="gtd-list" aria-label={t('speakerNaming.speakersOfThisTranscript')} style={{ border: '1px solid var(--color-border)', borderRadius: 'var(--radius-md)' }}>
          {rows.map((row) => (
            <li key={row.label} className="gtd-list__row">
              <SpeakerRowControls {...state.rowProps(row)} />
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

/**
 * A speaker label on a transcript line ("Speaker 3", or the name given): a button that opens that speaker's row in a
 * popover when the label can be named here, else the label as text. `name` is the name shown for it, if any.
 */
export function SpeakerLabel({ label, name, line }: { label: string; name?: string | undefined; line?: TranscriptLine }) {
  const state = React.useContext(NamingContext);
  const target = labelTarget(label, state?.naming ?? null);
  // The same speaker is on many lines: only the line it was opened from is the expanded one.
  const [mine, setMine] = React.useState<HTMLElement | null>(null);
  return (
    <SpeakerLabelView label={label} name={name} nameable={target === 'name'} expanded={Boolean(mine && state?.opened?.anchor === mine)}
      onOpen={(anchor) => { setMine(anchor); state?.openLabel(label, anchor, line); }} />
  );
}

/**
 * The lines of a transcript as the naming of this very transcript counts them: a moved line under its new speaker. A
 * reader outside a naming provider, or of a text that is not the source's, shows the lines as written.
 */
export function useLineMoves(): { apply: <P extends { time: string; speaker?: string; text: string }>(parts: readonly P[]) => MovedPart<P>[] } {
  const state = React.useContext(NamingContext);
  const moves = state?.moves;
  return React.useMemo(() => ({ apply: (parts) => applyLineMoves(parts, moves ?? []) }), [moves]);
}

/**
 * The small mark on a moved line: "moved", what it was moved from, and Restore original speaker, which gives it back to
 * the speaker the transcript labels it with (not the one it was at before the last move), where lines can be moved.
 * Nothing for a line that was not moved.
 */
export function MovedLineMark({ line }: { line: TranscriptLine }) {
  const state = React.useContext(NamingContext);
  if (!line.moved) return null;
  const named = state?.options.names.find((n) => n.label === line.moved);
  return <MovedLineMarkView from={line.moved} fromName={named?.name} canUndo={Boolean(state?.canMove)} busy={Boolean(state?.busy)} onUndo={() => state?.moveLine(line, line.moved!)} />;
}

/** How the mark looks: plain props, so it renders anywhere. */
export function MovedLineMarkView({ from, fromName, canUndo, busy = false, onUndo }: { from: string; fromName?: string | undefined; canUndo: boolean; busy?: boolean; onUndo?: () => void }) {
  const { t } = useLanguage();
  // The person when the speaker has a name, with the label: what the user sees on the other lines.
  const who = fromName ? `${fromName} (${from})` : from;
  return (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 'var(--space-1)', marginRight: 'var(--space-2)', verticalAlign: 'middle' }}>
      <span aria-hidden="true" title={t('speakerNaming.movedFrom', { label: who })}><Badge variant="muted" size="sm">{t('speakerNaming.moved')}</Badge></span>
      <span className="sr-only">{t('speakerNaming.movedFrom', { label: who })}</span>
      {canUndo && (
        <Button size="sm" variant="ghost" disabled={busy} aria-label={t('speakerNaming.moveThisLineBackTo', { label: who })} onClick={onUndo}>{t('speakerNaming.restoreOriginalSpeaker')}</Button>
      )}
    </span>
  );
}

/**
 * "Only this line: move to…": the other speakers of the transcript, then a new one, and a Move button. Nothing is sent
 * until Move is pressed: arrow keys on a closed picker change it in some browsers.
 */
export function MoveLineControl({ line, labels, names, busy, onMove }: { line: TranscriptLine; labels: readonly string[]; names: readonly SpeakerName[]; busy: boolean; onMove: (to: string) => void }) {
  const { t } = useLanguage();
  const [to, setTo] = React.useState('');
  return <MoveLineControlView t={t} line={line} labels={labels} names={names} busy={busy} value={to} onChoose={setTo} onMove={onMove} />;
}

/**
 * How "Only this line" looks, without state or hooks: choosing only changes `value` (`onChoose`); Move sends it. A
 * plain function, so a test can call it and press its controls.
 */
export function MoveLineControlView({ t, line, labels, names, busy, value, onChoose, onMove }: {
  t: Translate; line: TranscriptLine; labels: readonly string[]; names: readonly SpeakerName[]; busy: boolean; value: string; onChoose: (to: string) => void; onMove: (to: string) => void;
}) {
  const options = [
    { value: '', label: t('speakerNaming.chooseASpeaker') },
    ...moveTargets(labels, line.speaker ?? '', names),
    { value: 'new', label: t('speakerNaming.newSpeaker') },
    // Back to its own speaker is Restore original speaker on the line; here only somewhere else.
  ].filter((o) => o.value !== line.moved);
  return (
    <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'flex-end', gap: 'var(--space-2)', borderTop: '1px solid var(--color-border)', paddingTop: 'var(--space-3)' }}>
      <Select size="sm" label={t('speakerNaming.onlyThisLineMoveTo')} hint={t('speakerNaming.onlyThisLineHint')} value={value} options={options} disabled={busy} onChange={onChoose} style={{ flex: '1 1 180px' }} />
      <Button size="sm" variant="secondary" disabled={!value || busy} onClick={() => { if (value) onMove(value); }}>{t('speakerNaming.moveLine')}</Button>
    </div>
  );
}


/**
 * The transcript a naming provider read for `url`, for the reader that shows it: the same response, so the lines and
 * the labels that name are of one text. Null outside a provider for that URL; the reader then reads it itself.
 */
export function useNamingTranscript(url: string): TranscriptText | null {
  const state = React.useContext(NamingContext);
  return state && state.transcript.url === url ? state.transcript : null;
}

/** How a speaker label looks: the name (with the label after it), or the label; a button when it can be named. */
export function SpeakerLabelView({ label, name, nameable, expanded = false, onOpen }: {
  label: string; name?: string | undefined; nameable: boolean; expanded?: boolean; onOpen?: (anchor: HTMLElement) => void;
}) {
  const { t } = useLanguage();
  const shown = <>{name ?? label}{name && <span style={{ fontWeight: 400, color: 'var(--color-text-muted)' }}> ({label})</span>}</>;
  return (
    <span style={{ fontWeight: 600, marginRight: 'var(--space-1)' }}>
      {nameable ? (
        <Button size="sm" variant="ghost" className="gtd-reading-box__speaker" aria-haspopup="dialog" aria-expanded={expanded}
          aria-label={name ? t('speakerNaming.labelNamedChange', { label, name }) : t('speakerNaming.labelNotNamedYet', { label })}
          onClick={(e) => onOpen?.(e.currentTarget)}>
          {shown}
        </Button>
      ) : shown}:
    </span>
  );
}

/** How a speaker's row is laid out: in a list, stacked for a popover, or `compact`: only who it is, Listen and Remember voice. */
export type RowLayout = 'row' | 'stacked' | 'compact';

/**
 * A row of one source's naming, by label, inside its `SpeakerNamingProvider`: for a page that lists speakers its own
 * way (a list of voices still to remember across meetings), with the same actions and consent as the panel.
 */
export function NamingRow({ label, layout, adding = null }: {
  label: string; layout?: RowLayout;
  /**
   * The person's voice is remembered with too little speech: offer adding this recording, and how many seconds it still
   * needs. `again`: it was remembered with an earlier speaker model, and this recording remembers it again.
   */
  adding?: { seconds: number | null; again?: boolean } | null;
}) {
  const { t } = useLanguage();
  const state = React.useContext(NamingContext);
  const row = state?.rows.find((r) => r.label === label);
  if (!state || !row) return null;
  const props = state.rowProps(row);
  const remember = state.options.rememberable?.includes(label) ?? false;
  const canAdd = Boolean(adding && row.remembered && row.named?.ref && state.voicesEnabled && state.options.editable && remember);
  // A row on its own (not under the transcript it names) acts only on a voice that can be checked first: the verified
  // transcript gives its first words and where to listen.
  const gate = compactRowGate({ evidence: Boolean(props.evidence), read: Boolean(state.transcript.loaded), error: Boolean(state.transcript.error) });
  const unchecked = layout === 'compact' && !gate.act;
  const failed = layout === 'compact' && gate.failed;
  return (
    <div className="gtd-stack" style={{ gap: 'var(--space-2)' }}>
      {layout === 'compact' && state.error && !state.busy && <Notice tone="critical" title={t('speakerNaming.thatDidNotWork')}>{state.error}</Notice>}
      <SpeakerRowControls {...props} row={unchecked ? { ...row, canRemember: false } : row} {...(layout ? { layout } : {})}
        {...(canAdd && !unchecked ? { add: { seconds: adding!.seconds, again: Boolean(adding!.again), onAdd: () => state.add(label) } } : {})} />
      {failed && <p style={{ margin: 0, fontSize: 'var(--text-xs)', color: 'var(--color-text-muted)' }}>{t('voicesToLearn.checkOnTheMeetingPage')}</p>}
    </div>
  );
}

/** Everything one speaker's row shows and does. Plain props: a row can be used wherever a speaker is named. */
export interface SpeakerRowProps {
  row: SpeakerRow; evidence: SpeakerEvidence | undefined; editable: boolean; busy: boolean;
  /** The only expected person not named yet, offered for this speaker (from the meeting's people, not a voice). */
  invitee: Person | null; onUseInvitee: () => void; onDismissInvitee: () => void;
  options: PersonOption[];
  listening: boolean; canListen: boolean; onListen: (at: number) => void;
  onPick: (person: Person | null) => void; onPickValue: (value: string) => Person | null;
  onUse: () => void; onDismiss: () => void; onRemember: () => void;
}

/**
 * One speaker: who they are and what helps tell (left), then what can be done (right): the picker, Listen, a
 * suggestion with Use and Not them, and Remember voice. Wraps on a phone; `stacked` puts the parts under each other,
 * for a popover; `compact` leaves naming out (the name is given already) for a list of voices to remember. The caller
 * gives the frame (a list row, a popover).
 */
export function SpeakerRowControls({ row, evidence, editable: canEdit, busy, invitee, onUseInvitee, onDismissInvitee, options, listening, canListen, onListen, onPick, onPickValue, onUse, onDismiss, onRemember, layout = 'row', add }: SpeakerRowProps & {
  layout?: RowLayout;
  /** Add this recording to the person's remembered voice (it still needs `seconds` more speech). */
  add?: { seconds: number | null; again?: boolean; onAdd: () => void };
}) {
  const { t } = useLanguage();
  const [typing, setTyping] = React.useState(false);
  const hintId = React.useId();
  const rememberId = React.useId();
  const [typed, setTyped] = React.useState('');
  const at = evidence ? secondsOfTime(evidence.first.time) : null;
  const stacked = layout === 'stacked';
  const compact = layout === 'compact';
  // Naming (the picker, a suggestion, the expected person left) only where a name is given; Remember voice either way.
  const editable = canEdit && !compact;
  const pick = (value: string, search = '') => {
    // What was typed to look for the person, kept as the name to save: someone not in the list is often found that way.
    if (value === SOMEONE_ELSE) { setTyped(search); setTyping(true); return; }
    setTyping(false);
    onPick(value === NOT_NAMED ? null : onPickValue(value));
  };
  const saveTyped = () => { if (typed.trim() && !busy) { onPick({ name: typed.trim() }); setTyping(false); } };
  // Cancelling a new name gives the focus back to the picker it was chosen from.
  const pickerBox = React.useRef<HTMLDivElement>(null);
  const [refocus, setRefocus] = React.useState(false);
  React.useEffect(() => {
    if (!refocus || typing) return;
    setRefocus(false);
    pickerBox.current?.querySelector<HTMLElement>('[role="combobox"]')?.focus();
  }, [refocus, typing]);
  const cancelTyped = () => { setTyping(false); setRefocus(true); };
  const name = row.named?.ref === 'me' ? t('updateDetail.you2') : row.named?.name;
  // A compact row shows the person, not the speaker number: its controls are named after who is shown.
  const heard = compact && name ? name : row.label;
  // Your own voice, in the reader's language: never the English word inside a translated sentence.
  const suggested = row.suggestion ? suggestedName(row.suggestion, t('speakerNaming.you')) : null;
  return (
    // Stacked is one column that never wraps: a wrapping column is as wide as its widest child (a quote shortened
    // with an ellipsis is its whole line), and the popover then scrolls sideways.
    <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'flex-start', gap: 'var(--space-3)', ...(stacked ? { flexDirection: 'column', flexWrap: 'nowrap', alignItems: 'stretch' } : {}) }}>
      <div style={{ flex: stacked ? '0 0 auto' : '1 1 260px', minWidth: 0, display: 'flex', flexDirection: 'column', gap: 'var(--space-1)' }}>
        {/* In a popover its title says which speaker, and the picker who it is: only what adds to them. */}
        {stacked ? row.remembered && <span><Badge variant="accent-subtle" size="sm">{t('speakerNaming.voiceRemembered')}</Badge></span> : (
          <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 'var(--space-2)' }}>
            {!compact && <span className="gtd-chip">{row.label}</span>}
            <span style={{ fontWeight: 600, fontSize: 'var(--text-sm)', color: name ? 'var(--color-text)' : 'var(--color-text-muted)' }}>{name ?? t('speakerNaming.notNamedYet')}</span>
            {row.remembered && <Badge variant="accent-subtle" size="sm">{t('speakerNaming.voiceRemembered')}</Badge>}
          </div>
        )}
        {evidence && (
          <p style={{ margin: 0, fontSize: 'var(--text-sm)', color: 'var(--color-text-secondary)', display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 'var(--space-2)' }}>
            <span className="truncate" title={evidence.first.text} style={{ flex: '1 1 200px', minWidth: 0 }}>&ldquo;{evidence.first.text}&rdquo;</span>
            <span style={{ fontSize: 'var(--text-xs)', color: 'var(--color-text-muted)' }}>
              {rich(t, 'speakerNaming.firstAtParts', { count: evidence.count, replace: evidence.first.time.replace(/^00:/, '') })}
            </span>
            {canListen && at !== null && (
              <Button size="sm" variant="ghost" aria-label={listening ? t('speakerNaming.stopListeningTo', { label: heard }) : t('speakerNaming.listenTo', { label: heard })} aria-pressed={listening} onClick={() => onListen(at)}>
                {listening ? t('meetingVersions.stop') : t('speakerNaming.listen')}
              </Button>
            )}
          </p>
        )}
      </div>
      <div style={{ flex: stacked ? '0 0 auto' : '0 1 300px', minWidth: 0, display: 'flex', flexDirection: 'column', gap: 'var(--space-2)' }}>
        {editable && row.suggestion && suggested && (
          <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 'var(--space-2)', padding: 'var(--space-2) var(--space-3)', borderRadius: 'var(--radius-md)', background: 'var(--color-accent-subtle)', fontSize: 'var(--text-sm)' }}>
            <span style={{ flex: '1 1 140px' }}>{rich(t, 'speakerNaming.soundsLike', { strong: <strong>{suggested}</strong> })}</span>
            {/* The two answers stay together: when the name leaves no room, they go under it as one pair, not one by one. */}
            <span style={{ display: 'inline-flex', gap: 'var(--space-1)', marginLeft: 'auto', flexShrink: 0 }}>
              <Button size="sm" variant="secondary" disabled={busy} aria-label={t('speakerNaming.name', { label: row.label, name: suggested })} onClick={onUse}>{t('speakerNaming.use')}</Button>
              <Button size="sm" variant="ghost" disabled={busy} aria-label={t('speakerNaming.isNot', { label: row.label, name: suggested })} onClick={onDismiss}>{t('speakerNaming.notThem')}</Button>
            </span>
          </div>
        )}
        {editable && invitee && (
          <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 'var(--space-2)', padding: 'var(--space-2) var(--space-3)', borderRadius: 'var(--radius-md)', border: '1px dashed var(--color-border)', fontSize: 'var(--text-sm)' }}>
            <span id={hintId} style={{ flex: '1 1 140px' }}>{rich(t, 'speakerNaming.onlyExpectedPersonLeft', { strong: <strong>{invitee.ref === 'me' ? t('updateDetail.you2') : invitee.name}</strong> })}</span>
            {/* Named by what they show, described by the hint: voice control finds them by their visible words. */}
            <span style={{ display: 'inline-flex', gap: 'var(--space-1)', marginLeft: 'auto', flexShrink: 0 }}>
              <Button size="sm" variant="secondary" disabled={busy} aria-describedby={hintId} onClick={onUseInvitee}>{t('speakerNaming.useName')}</Button>
              <Button size="sm" variant="ghost" disabled={busy} aria-describedby={hintId} onClick={onDismissInvitee}>{t('speakerNaming.notThem')}</Button>
            </span>
          </div>
        )}
        {editable && (typing ? (
          // Escape here cancels the new name only; the popover it may be in stays open.
          <div data-own-escape style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'flex-end', gap: 'var(--space-2)' }}>
            <Input size="sm" label={t('speakerNaming.nameOf', { label: row.label })} value={typed} autoFocus placeholder={t('speakerNaming.aNameNotAStakeholder')} onChange={setTyped}
              onKeyDown={(e) => { if (e.nativeEvent.isComposing || e.keyCode === 229) return; if (e.key === 'Enter') saveTyped(); if (e.key === 'Escape') cancelTyped(); }} style={{ flex: '1 1 160px' }} />
            <Button size="sm" variant="ghost" onClick={cancelTyped}>{t('cancel')}</Button>
            <Button size="sm" variant="secondary" disabled={!typed.trim() || busy} onClick={saveTyped}>{t('speakerNaming.saveName')}</Button>
          </div>
        ) : (
          <div ref={pickerBox}><SearchSelect size="sm" aria-label={t('speakerNaming.whoIs', { label: row.label })} placeholder={t('speakerNaming.typeToFind')} value={personValue(row.named)} options={options} disabled={busy} onChange={pick} /></div>
        ))}
        {row.canRemember && (compact ? (
          <Button size="sm" variant="secondary" disabled={busy} aria-label={personWords(t, { me: row.named?.ref === 'me', name: row.named!.name }).rememberTheVoiceOf} onClick={onRemember} style={{ alignSelf: 'flex-start' }}>
            {t('speakerNaming.rememberVoice')}
          </Button>
        ) : (
          // Right after naming, where the eye is: what remembering gives, and the button that asks for consent.
          <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 'var(--space-2)', padding: 'var(--space-2) var(--space-3)', borderRadius: 'var(--radius-md)', border: '1px solid var(--color-border)', fontSize: 'var(--text-sm)' }}>
            <span id={rememberId} style={{ flex: '1 1 160px', minWidth: 0, overflowWrap: 'anywhere' }}>{row.named?.ref === 'me' ? t('speakerNaming.rememberYourPrompt') : t('speakerNaming.rememberPrompt', { name: row.named!.name })}</span>
            <Button size="sm" variant="secondary" disabled={busy} aria-label={personWords(t, { me: row.named?.ref === 'me', name: row.named!.name }).rememberTheVoiceOf} aria-describedby={rememberId} onClick={onRemember}>{t('speakerNaming.rememberVoice')}</Button>
          </div>
        ))}
        {add && name && (
          <>
            <Button size="sm" variant="secondary" wrap disabled={busy} onClick={add.onAdd} style={{ alignSelf: 'flex-start' }}>{add.again ? personWords(t, { me: row.named?.ref === 'me', name }).rememberAgain : personWords(t, { me: row.named?.ref === 'me', name }).addToVoice}</Button>
            {add.seconds !== null && add.seconds > 0 && <span style={{ fontSize: 'var(--text-xs)', color: 'var(--color-text-muted)' }}>{t('voicesToLearn.needsMore', { count: Math.ceil(add.seconds) })}</span>}
          </>
        )}
      </div>
    </div>
  );
}

/** One short clip at a time: a speaker's first words, to recognise the voice. `key` says whose clip it is. */
interface Clip { playing: string | null; toggle: (key: string, at: number, url: string) => void }

function useClip(): Clip {
  const audio = React.useRef<HTMLAudioElement | null>(null);
  const [playing, setPlaying] = React.useState<string | null>(null);
  React.useEffect(() => () => { audio.current?.pause(); }, []);
  const toggle = (key: string, at: number, url: string) => {
    // Starting another clip stops the one playing: never two voices at once.
    audio.current?.pause();
    if (playing === key) { setPlaying(null); return; }
    const a = new Audio(`${url}#t=${at},${at + CLIP_SECONDS}`);
    a.onpause = () => setPlaying((p) => (p === key ? null : p));
    a.onended = a.onpause;
    audio.current = a;
    setPlaying(key);
    a.play().catch(() => setPlaying((p) => (p === key ? null : p)));
  };
  return { playing, toggle };
}

/** Asks for the person's consent before their voice is first remembered. Nothing is saved until it is given. */
function RememberVoiceDialog({ row, evidence, consentText, consentVersion, busy, minSeconds, onCancel, onConfirm, error }: {
  row: SpeakerRow; evidence: SpeakerEvidence | undefined; consentText: string; consentVersion: number; busy: boolean; minSeconds: number; error: string | null; onCancel: () => void; onConfirm: () => void;
}) {
  const { t } = useLanguage();
  const [agreed, setAgreed] = React.useState(false);
  const me = row.named!.ref === 'me';
  return (
    <Modal isOpen onClose={onCancel} size="sm" title={me ? t('speakerNaming.rememberYourVoice') : t('speakerNaming.rememberSVoice', { name: row.named!.name })}
      description={t('speakerNaming.thenTheAppCanSuggest')}
      footer={<FormActions>
        <Button variant="ghost" onClick={onCancel}>{t('cancel')}</Button>
        <Button variant="primary" disabled={!agreed || busy} loading={busy} onClick={onConfirm}>{t('speakerNaming.rememberVoice')}</Button>
      </FormActions>}>
      <div className="gtd-stack" style={{ gap: 'var(--space-3)', fontSize: 'var(--text-sm)' }}>
        {error && <Notice tone="critical" title={t('speakerNaming.theVoiceCouldNotBe')}>{error}</Notice>}
        <p style={{ margin: 0 }}>
          {evidence
            ? rich(t, personWords(t, { me, name: row.named!.name }).checkKey(true), { strong: <strong>{row.label}</strong>, words: `${evidence.first.text.slice(0, 80)}${evidence.first.text.length > 80 ? '…' : ''}`, person: row.named!.name })
            : rich(t, personWords(t, { me, name: row.named!.name }).checkKey(false), { strong: <strong>{row.label}</strong>, person: row.named!.name })}
        </p>
        <p style={{ margin: 0 }}>
          {rich(t, 'speakerNaming.aVoiceIsBiometricData', { label: row.label, minSeconds: minSeconds })}
        </p>
        <label style={{ display: 'flex', alignItems: 'flex-start', gap: 'var(--space-2)' }}>
          <input type="checkbox" checked={agreed} onChange={(e) => setAgreed(e.target.checked)} style={{ marginTop: 3 }} />
          <span>{consentWording({ me, person: row.named!.name, consentText, consentVersion, t: (key, vars) => (key === 'speakerNaming.personAgreed' ? t(key, { person: vars?.person ?? '' }) : t('speakerNaming.iAgreeThatMyVoice')) })}</span>
        </label>
        <p style={{ margin: 0, color: 'var(--color-text-secondary)' }}>
          {rich(t, 'speakerNaming.itStaysOnThisComputer', { value: me ? t('speakerNaming.inSettingsVoices') : t('speakerNaming.onSPage', { name: row.named!.name }) })}
        </p>
        <p style={{ margin: 0, color: 'var(--color-text-secondary)' }}>{t('rememberedVoices.suggestionsGoWithTheDigest')}</p>
      </div>
    </Modal>
  );
}
