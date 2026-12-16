import { tr } from '@/i18n/current';
import type { MessageKey, Translate } from '../../../server/src/i18n/messages';
import type { OriginalSpeakers, RememberedVoice, SpeakerName, SpeakerSuggestion, Stakeholder } from '@/types';

/**
 * What the page says about remembered voices (Recognize known voices, docs/voiceprints.md). Pure, so the rules are
 * tested once: which speakers can be remembered, which suggestions to show, and how a remembered voice stands.
 */

/** One speaker of a transcript as the naming row shows it. */
export interface SpeakerRow {
  label: string;
  named: SpeakerName | undefined;
  /** "Sounds like": only for a speaker not named yet, and only for a person who is still a stakeholder. */
  suggestion: (SpeakerSuggestion & { name: string }) | null;
  /** The voice can be remembered: named with a stakeholder (or you), with speech of their own, and not remembered from this yet. */
  canRemember: boolean;
  /** The person's voice is already remembered on this computer. */
  remembered: boolean;
}

/** Who a suggestion names, as the page writes it: your own voice in the reader's language (`you`), else the person's name. */
export function suggestedName(suggestion: { ref: string; name: string }, you: string): string {
  return suggestion.ref === 'me' ? you : suggestion.name;
}

export function speakerRows(input: {
  labels: string[]; names: SpeakerName[]; suggestions: SpeakerSuggestion[]; rememberable: string[];
  /** The voices remembered now; undefined while they are not known. A suggestion needs its voice still remembered. */
  people: Pick<Stakeholder, 'id' | 'name'>[]; prints: Pick<RememberedVoice, 'ref' | 'damaged'>[] | undefined; enabled: boolean;
}): SpeakerRow[] {
  const people = new Map(input.people.map((p) => [p.id, p.name] as const));
  const remembered = new Set((input.prints ?? []).filter((p) => !p.damaged).map((p) => p.ref));
  const suggestions = currentSuggestions(input.suggestions, input.prints);
  return input.labels.map((label) => {
    const named = input.names.find((n) => n.label === label);
    const s = named ? undefined : suggestions.find((x) => x.label === label);
    const name = s ? (s.ref === 'me' ? 'you' : people.get(s.ref)) : undefined;
    const ref = named?.ref;
    return {
      label, named,
      suggestion: s && name ? { ...s, name } : null,
      canRemember: input.enabled && Boolean(ref && (ref === 'me' || people.has(ref))) && input.rememberable.includes(label) && !remembered.has(ref!),
      remembered: Boolean(ref && remembered.has(ref)),
    };
  });
}

/**
 * The suggestions still backed by a remembered voice: one whose voice was forgotten since it was made is not shown any
 * more, without waiting for the page to be read again. While the remembered voices are not known (not read yet, or
 * the last read failed: `prints` undefined), none: a suggestion is never offered on a voice that may be gone.
 */
export function currentSuggestions<S extends Pick<SpeakerSuggestion, 'ref'>>(suggestions: S[], prints: Pick<RememberedVoice, 'ref'>[] | undefined): S[] {
  if (!prints) return [];
  const kept = new Set(prints.map((p) => p.ref));
  return suggestions.filter((s) => kept.has(s.ref));
}

/** The tag a remembered voice gets, and whether it is a warning. */
export function voiceTag(v: Pick<RememberedVoice, 'damaged' | 'stakeholder' | 'stale_model' | 'ready'>): { text: string; warning: boolean } {
  if (v.damaged) return { text: tr('voiceprints.cannotBeRead'), warning: true };
  if (!v.stakeholder) return { text: tr('voiceprints.noLongerAStakeholder'), warning: true };
  if (v.stale_model) return { text: tr('voiceprints.madeWithAnOlderSpeaker'), warning: true };
  if (!v.ready) return { text: tr('voiceprints.voiceRememberedNeedsMoreSpeech'), warning: false };
  return { text: tr('speakerNaming.voiceRemembered'), warning: false };
}

/** The consent wording for one person (the server sends it with `{person}` for the name). */
export const consentFor = (text: string, person: string): string => text.split('{person}').join(person);

/** The consent wording this dashboard has in every language; the server's own text is shown for any other version. */
export const LOCALIZED_CONSENT_VERSION = 1;

/**
 * What the consent box says: the person agreeing, in the viewer's language, for the wording the server asks
 * (`consentVersion`), so its meaning is the one recorded; a newer wording than this dashboard knows is shown as sent.
 */
export function consentWording({ me, person, consentText, consentVersion, t }: {
  me: boolean; person: string; consentText: string; consentVersion: number;
  t: (key: 'speakerNaming.iAgreeThatMyVoice' | 'speakerNaming.personAgreed', vars?: { person: string }) => string;
}): string {
  if (me) return t('speakerNaming.iAgreeThatMyVoice');
  return consentVersion === LOCALIZED_CONSENT_VERSION ? t('speakerNaming.personAgreed', { person }) : consentFor(consentText, person);
}

/**
 * The words for controls and checks about one named person. The viewer's own row has its own sentences ("your
 * voice", "Check this is you"): a localized "You" in a name slot reads "You's voice" or "comprueba que es Tú".
 */
export function personWords(t: Translate, who: { me: boolean; name: string }) {
  return {
    addToVoice: who.me ? t('voicesToLearn.addToYourVoice') : t('voicesToLearn.addToVoice', { name: who.name }),
    rememberAgain: who.me ? t('voicesToLearn.rememberYourVoiceAgain') : t('voicesToLearn.rememberVoiceAgain', { name: who.name }),
    notNowFor: who.me ? t('voicesToLearn.notNowForYou') : t('voicesToLearn.notNowFor', { name: who.name }),
    rememberTheVoiceOf: who.me ? t('speakerNaming.rememberTheVoiceOfYou') : t('speakerNaming.rememberTheVoiceOf', { name: who.name }),
    /** The check before remembering a voice, for `rich` (`{strong}`, `{words}`, and `{person}` when not yours). */
    checkKey: (said: boolean): MessageKey => who.me
      ? (said ? 'speakerNaming.checkFromSaidYou' : 'speakerNaming.checkFromYou')
      : (said ? 'speakerNaming.checkFromSaid' : 'speakerNaming.checkFrom'),
  };
}

/** How much speech, for people: "45 s", "2 min 5 s". */
export function speechLength(seconds: number): string {
  const s = Math.round(seconds);
  if (s < 60) return `${s} s`;
  return tr('voiceprints.min', { floor: Math.floor(s / 60), value: s % 60 ? ` ${s % 60} s` : '' });
}

// ---- the speakers panel ----------------------------------------------------------------------------------------

/** What helps recognise a speaker: the first thing they said and when, and how many parts are theirs. */
export interface SpeakerEvidence { first: { time: string; text: string }; count: number }

export function speakerEvidence(parts: readonly { time: string; speaker?: string; text: string }[]): Map<string, SpeakerEvidence> {
  const out = new Map<string, SpeakerEvidence>();
  for (const p of parts) {
    if (!p.speaker) continue;
    const seen = out.get(p.speaker);
    if (seen) seen.count++;
    else out.set(p.speaker, { first: { time: p.time, text: p.text }, count: 1 });
  }
  return out;
}

/** Seconds of a transcript time (`00:01:05`, `01:05`); null when it is not one. */
export function secondsOfTime(time: string): number | null {
  const m = /^(?:(\d+):)?(\d{1,2}):(\d{2})$/.exec(time);
  return m ? Number(m[1] ?? 0) * 3600 + Number(m[2]) * 60 + Number(m[3]) : null;
}

/** The value of a person in the picker: by stakeholder id, or by a typed name. */
export const NOT_NAMED = '';
export const SOMEONE_ELSE = '__other';
const valueOf = (person: { name: string; ref?: string } | undefined) => (!person ? NOT_NAMED : person.ref ? `ref:${person.ref}` : `name:${person.name}`);
export { valueOf as personValue };

/**
 * The picker for one speaker: who the meeting expected first (you among them), then every other stakeholder, then
 * "Someone else…". A person already given to another speaker says so, and can still be chosen (diarization can split
 * one person in two). A typed name in use stays listed, so the current value always shows.
 */
/** One line of the person picker; `keywords` find it by role and organization, a `pinned` one is always listed. */
export interface PersonOption { value: string; label: string; group?: string; keywords?: string[]; pinned?: boolean }

export function personOptions(input: {
  label: string;
  choices: { option: string; person: { name: string; ref?: string }; keywords?: string[] }[];
  expected: ReadonlySet<string>;
  names: SpeakerName[];
}): PersonOption[] {
  const takenBy = new Map<string, string>();
  for (const n of input.names) if (n.label !== input.label) takenBy.set(valueOf(n), n.label);
  const current = input.names.find((n) => n.label === input.label);
  const item = (person: { name: string; ref?: string }, shown: string, group: string, keywords?: string[]): PersonOption => {
    const value = valueOf(person);
    const other = takenBy.get(value);
    return { value, label: other ? tr('voiceprints.also', { shown, other }) : shown, group, ...(keywords?.length ? { keywords } : {}) };
  };
  const seen = new Set<string>();
  const expected: PersonOption[] = [];
  const others: PersonOption[] = [];
  const meChoice = input.choices.find((c) => c.person.ref === 'me');
  const me = item(meChoice?.person ?? { name: tr('voiceprints.me'), ref: 'me' }, meChoice ? tr('updateDetail.you', { name: meChoice.person.name }) : tr('updateDetail.you2'), tr('voiceprints.expectedAtThisMeeting'));
  expected.push(me);
  seen.add(me.value);
  for (const c of input.choices) {
    const value = valueOf(c.person);
    if (seen.has(value)) continue;
    seen.add(value);
    const isExpected = input.expected.has(c.person.ref ?? `name:${c.person.name.toLowerCase()}`);
    (isExpected ? expected : others).push(item(c.person, c.option, isExpected ? tr('voiceprints.expectedAtThisMeeting') : tr('voiceprints.otherStakeholders'), c.keywords));
  }
  const typed = current && !current.ref && !seen.has(valueOf(current)) ? [{ value: valueOf(current), label: current.name, group: tr('voiceprints.namedByHand') }] : [];
  // "Not named yet" and "Someone else…" stay listed whatever is typed: the way out, and the way to a name not listed.
  return [{ value: NOT_NAMED, label: tr('speakerNaming.notNamedYet'), pinned: true }, ...expected, ...others, ...typed, { value: SOMEONE_ELSE, label: tr('voiceprints.someoneElse'), pinned: true }];
}

/** The person a picker value stands for; null for "not named". */
export function personOf(value: string, choices: { person: { name: string; ref?: string } }[], names: SpeakerName[]): { name: string; ref?: string } | null {
  if (value === NOT_NAMED || value === SOMEONE_ELSE) return null;
  const found = choices.find((c) => valueOf(c.person) === value)?.person ?? names.find((n) => valueOf(n) === value);
  if (found) return { name: found.name, ...(found.ref ? { ref: found.ref } : {}) };
  if (value === 'ref:me') return { name: tr('voiceprints.me'), ref: 'me' };
  return value.startsWith('name:') ? { name: value.slice(5) } : null;
}

/** One line on where naming stands: "2 of 4 speakers named · 1 suggestion to review". */
export function speakersSummary(rows: Pick<SpeakerRow, 'named' | 'suggestion'>[]): string {
  const named = rows.filter((r) => r.named).length;
  const suggested = rows.filter((r) => !r.named && r.suggestion).length;
  return [
    tr('voiceprints.namedOfSpeakers', { count: rows.length, named }),
    ...(suggested ? [tr('voiceprints.suggestionsToReview', { count: suggested })] : []),
  ].join(' · ');
}

// ---- names on a reviewed meeting's original transcript ----------------------------------------------------------

/**
 * The original transcripts whose names belong to the source the page shows: those recorded for that very source (its
 * kept recording, or its transcript), and only while the current version shows that very transcript. A Transcribe
 * again version of the source has its own speakers instead. Usually one; two recordings whose audio was not kept can
 * share one transcript, and the user then picks the recording.
 */
export function originalsFor(originals: readonly OriginalSpeakers[] | undefined, shown: { file: string } | undefined): OriginalSpeakers[] {
  return shown ? (originals ?? []).filter((o) => o.file === shown.file && o.shown) : [];
}

/** The one to name: the recording picked among them, else the first. */
export function originalFor(originals: readonly OriginalSpeakers[] | undefined, shown: { file: string } | undefined, picked: string | null = null): OriginalSpeakers | null {
  const mine = originalsFor(originals, shown);
  return mine.find((o) => o.recording === picked) ?? mine[0] ?? null;
}

/** The labels whose voice can be remembered from an original: with stretches of their own, and the recording kept. */
export function originalRememberable(o: Pick<OriginalSpeakers, 'labels' | 'audio_kept' | 'timings'>): string[] {
  return o.audio_kept && o.timings ? o.labels.filter((l) => l.can_remember).map((l) => l.label) : [];
}

/**
 * What the panel says about remembering voices: nothing, or why it cannot be done here (and what can). While the
 * meeting's update waits for review there is no Transcribe again yet, so it says only that naming still works.
 */
export function originalVoiceNote(o: Pick<OriginalSpeakers, 'audio_kept' | 'timings' | 'review'>): 'none' | 'transcribe_again' | 'not_kept' | 'review_no_timings' | 'review_not_kept' {
  if (o.audio_kept && o.timings) return 'none';
  if (o.review) return o.audio_kept ? 'review_no_timings' : 'review_not_kept';
  return o.audio_kept ? 'transcribe_again' : 'not_kept';
}

// ---- who is left: a hint from the meeting's own people, never from a voice ----------------------------------------

/**
 * "The only expected person not named yet": when exactly one speaker is still unnamed, nothing suggests a remembered
 * voice for them (`suggested`: every label with a voice suggestion, shown or still loading), every named speaker is a
 * different one of the people the meeting expected, and exactly one of those people is left. A named speaker counts by
 * stakeholder first; a name typed by hand only when it is one expected person's name and nobody else's. You ("me") may
 * be named without being on the list. Anything else (two left, a split speaker, a guest not on the list, a name that
 * could be two people) shows nothing. A hint only: Use name names them the ordinary way.
 */
export function remainingInvitee(input: {
  rows: Pick<SpeakerRow, 'label' | 'named' | 'suggestion'>[];
  participants: { name: string; ref?: string }[];
  suggested?: readonly string[];
}): { label: string; person: { name: string; ref?: string } } | null {
  const unnamed = input.rows.filter((r) => !r.named);
  if (unnamed.length !== 1) return null;
  const open = unnamed[0]!;
  if (open.suggestion || input.suggested?.includes(open.label)) return null;
  const nameKey = (name: string) => name.trim().toLowerCase();
  // The expected people, each once: by stakeholder, or by name for someone who is not one.
  const roster: { name: string; ref?: string }[] = [];
  const seen = new Set<string>();
  for (const p of input.participants) {
    if (!p.name.trim()) continue;
    const key = p.ref ? `ref:${p.ref}` : `name:${nameKey(p.name)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    roster.push(p);
  }
  if (!roster.length) return null;
  const given = new Set<number>();
  let meOffList = false;
  for (const r of input.rows) {
    if (!r.named) continue;
    const { ref, name } = r.named;
    let match: number[];
    if (ref) {
      match = roster.flatMap((p, i) => (p.ref === ref ? [i] : []));
      // You, named once without being on the list; named twice is a split speaker like any other.
      if (!match.length && ref === 'me') {
        if (meOffList) return null;
        meOffList = true;
        continue;
      }
    } else {
      match = roster.flatMap((p, i) => (nameKey(p.name) === nameKey(name) ? [i] : []));
    }
    // Not on the list, could be two people, or already given to another speaker (a split): no hint.
    if (match.length !== 1 || given.has(match[0]!)) return null;
    given.add(match[0]!);
  }
  const left = roster.filter((_, i) => !given.has(i));
  if (left.length !== 1) return null;
  const person = left[0]!;
  return { label: open.label, person: { name: person.name, ...(person.ref ? { ref: person.ref } : {}) } };
}

/** The people a reviewed meeting expected: the attendees of its confirmed record (a stale stakeholder link by name only). */
export function recordParticipants(record: { confirmation?: string | null; attendees: { name: string; ref: string | null; ref_found?: boolean }[] } | null | undefined): { name: string; ref?: string }[] {
  if (!record || record.confirmation !== 'confirmed') return [];
  return record.attendees.filter((a) => a.name.trim()).map((a) => ({ name: a.name, ...(a.ref && a.ref_found !== false ? { ref: a.ref } : {}) }));
}

/** A recording kept (or meant to be kept) for a while to remember voices, as the server reports it. */
export interface VoiceRecordingState { until: string | null; removed_at: string | null; why?: 'expired' | 'revoked' | 'removed' | 'no_room' | null }

export type VoiceRecordingLine = { kind: 'kept'; until: string; count: number } | { kind: 'removed'; at: string } | { kind: 'no_room' };

/**
 * What a page says about recordings kept to remember voices, from what the server reports (never from a date alone):
 * kept until the earliest deadline while one is still kept (and how many), else removed on the last removal, else not
 * kept for lack of room. Null when none was meant to be kept that way.
 */
export function voiceRecordingLine(list: readonly VoiceRecordingState[] | undefined): VoiceRecordingLine | null {
  const kept = (list ?? []).flatMap((v) => (v.until ? [v.until] : [])).sort();
  if (kept.length) return { kind: 'kept', until: kept[0]!, count: kept.length };
  const removed = (list ?? []).flatMap((v) => (v.removed_at ? [v.removed_at] : [])).sort();
  if (removed.length) return { kind: 'removed', at: removed[removed.length - 1]! };
  return (list ?? []).some((v) => v.why === 'no_room') ? { kind: 'no_room' } : null;
}

/** Days a recording is kept to remember voices when the user says yes. */
export const VOICE_RECORDING_DAYS = 14;

/**
 * Whether to ask once whether recordings are kept for a while to remember voices: Recognize known voices is on, Keep
 * recordings (for good) is off, and the user has not answered yet.
 */
export function asksToKeepForVoices(s: { recognize_voices?: boolean; keep_recordings: boolean; keep_recordings_for_voices?: number | null } | null | undefined): boolean {
  return Boolean(s && s.recognize_voices && !s.keep_recordings && s.keep_recordings_for_voices === null);
}
