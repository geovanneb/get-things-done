/**
 * Who speaks in a transcript, as data the queue and the meeting folders share: the names a user gave, the stretches
 * where each speaker speaks alone (times only), and "sounds like" suggestions from remembered voices. Pure parsing.
 */

import { lineTextHash, movesRevision, speakerLabelOf, transcriptTurnList } from '../utils/transcriptTurns';

export { lineTextHash, movesRevision };

const SHA256 = /^[0-9a-f]{64}$/;
const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {});

/** A speaker label of a transcript (`Speaker 2`) and the person the user says it is. */
export interface SpeakerName { label: string; name: string; ref?: string }
export interface SpeakerNames { transcript_sha256: string; names: SpeakerName[] }

export const SPEAKER_LABEL = /^Speaker \d{1,3}$/;
/** As many voices as speaker detection finds in a long meeting, with room to spare. */
export const MAX_SPEAKER_NAMES = 200;

/** The names a user gave, each label once: what a request sends and what a manifest holds. */
export function parseSpeakerNames(value: unknown): SpeakerName[] {
  const seen = new Set<string>();
  return (Array.isArray(value) ? value : []).flatMap((entry) => {
    const o = obj(entry);
    const label = typeof o['label'] === 'string' ? o['label'] : '';
    const name = typeof o['name'] === 'string' ? o['name'].trim().replace(/\s+/g, ' ').slice(0, 120) : '';
    const ref = typeof o['ref'] === 'string' && /^(STK-\d{4}|me)$/.test(o['ref']) ? o['ref'] : undefined;
    if (!SPEAKER_LABEL.test(label) || !name || seen.has(label)) return [];
    seen.add(label);
    return [{ label, name, ...(ref ? { ref } : {}) }];
  }).slice(0, MAX_SPEAKER_NAMES);
}

/** Each speaker label's clean stretches, as `[start, end]` seconds, for the transcript with this hash. */
export interface SpeakerVoices { transcript_sha256: string; voices: { label: string; intervals: [number, number][]; seconds: number }[] }
/**
 * "Sounds like" hints for the transcript with this hash, made with the speaker model of `model_sha256`: a hint made
 * with another model, or for another transcript, is never shown or used.
 */
export interface SpeakerSuggestions { transcript_sha256: string; model_sha256: string; items: SpeakerSuggestion[] }
export interface SpeakerSuggestion { label: string; ref: string; score: number }

/** A recording's speaker stretches, as stored: each label once, finite increasing times, at most the voice caps. */
export function parseSpeakerVoices(value: unknown): SpeakerVoices | undefined {
  const o = obj(value);
  if (typeof o['transcript_sha256'] !== 'string' || !SHA256.test(o['transcript_sha256']) || !Array.isArray(o['voices'])) return undefined;
  const seen = new Set<string>();
  const voices = o['voices'].slice(0, MAX_SPEAKER_NAMES).flatMap((entry) => {
    const v = obj(entry);
    const label = v['label'];
    if (typeof label !== 'string' || !SPEAKER_LABEL.test(label) || seen.has(label) || !Array.isArray(v['intervals']) || v['intervals'].length > 64) return [];
    const intervals = v['intervals'].filter((i): i is [number, number] => Array.isArray(i) && i.length === 2 && i.every((x) => typeof x === 'number' && Number.isFinite(x) && x >= 0) && i[1] > i[0]);
    if (intervals.length !== v['intervals'].length) return [];
    seen.add(label);
    return [{ label, intervals, seconds: typeof v['seconds'] === 'number' && Number.isFinite(v['seconds']) ? v['seconds'] : 0 }];
  });
  return { transcript_sha256: o['transcript_sha256'], voices };
}

/** The speaker labels a transcript really has: those on its `#3 [start → end] Speaker 2` lines, never words someone said. */
export function transcriptSpeakers(markdown: string): Set<string> {
  return new Set([...markdown.matchAll(/^(?:#\d+ )?\[\d\d:\d\d:\d\d → \d\d:\d\d:\d\d\] (Speaker \d{1,3})$/gm)].map((m) => m[1]!));
}

export function parseSpeakerSuggestions(value: unknown): SpeakerSuggestions | undefined {
  const o = obj(value);
  if (typeof o['transcript_sha256'] !== 'string' || !SHA256.test(o['transcript_sha256']) || typeof o['model_sha256'] !== 'string' || !SHA256.test(o['model_sha256']) || !Array.isArray(o['items'])) return undefined;
  const seen = new Set<string>();
  const items = o['items'].slice(0, MAX_SPEAKER_NAMES).flatMap((entry) => {
    const i = obj(entry);
    if (typeof i['label'] !== 'string' || !SPEAKER_LABEL.test(i['label']) || seen.has(i['label']) || typeof i['ref'] !== 'string' || !/^(STK-\d{4}|me)$/.test(i['ref'])
      || typeof i['score'] !== 'number' || !(i['score'] >= -1 && i['score'] <= 1)) return [];
    seen.add(i['label']);
    return [{ label: i['label'], ref: i['ref'], score: i['score'] }];
  });
  return { transcript_sha256: o['transcript_sha256'], model_sha256: o['model_sha256'], items };
}


/**
 * Who a confirmed meeting record says the speakers are, as one meeting's folder may take them (F2: name each speaker
 * once). Only people the record names with a stakeholder (or `me`) who is still one, each with the transcript it is
 * from (`source`, a file name of the reviewed version) and the hash that transcript had when the record was confirmed
 * (`evidence`). `key` names the record version (`<update>/<record>@<revision>`): a folder that took it once never
 * takes it again, so a name the user removed afterwards stays removed.
 */
export interface ConfirmedSpeakers {
  key: string;
  speakers: { label: string; source: string; name: string; ref: string }[];
  evidence: Record<string, string>;
}

/**
 * The names a confirmed record gives one transcript: only when the record's evidence for it is exactly this hash, only
 * labels the transcript really has, and never a label the record names twice with different people. In label order.
 */
export function confirmedNames(confirmed: ConfirmedSpeakers | null, transcript: string, transcriptSha256: string, labels: ReadonlySet<string>): SpeakerName[] {
  if (!confirmed || confirmed.evidence[transcript] !== transcriptSha256) return [];
  const byLabel = new Map<string, SpeakerName | null>();
  for (const s of confirmed.speakers) {
    if (s.source !== transcript || !labels.has(s.label) || !/^(STK-\d{4}|me)$/.test(s.ref)) continue;
    const [person] = parseSpeakerNames([{ label: s.label, name: s.name, ref: s.ref }]);
    if (!person) continue;
    const had = byLabel.get(s.label);
    // The same label named as two people: unclear, so neither.
    byLabel.set(s.label, had === undefined || (had && had.ref === person.ref) ? person : null);
  }
  return [...byLabel.values()].filter((n): n is SpeakerName => n !== null).sort((a, b) => Number(a.label.slice(8)) - Number(b.label.slice(8)));
}

/** Fills names in: a label already named keeps its name; only labels with none get one. */
export function fillNames(have: readonly SpeakerName[], add: readonly SpeakerName[]): { names: SpeakerName[]; filled: string[] } {
  const named = new Set(have.map((n) => n.label));
  const filled = add.filter((n) => !named.has(n.label));
  const names = [...have, ...filled].sort((a, b) => Number(a.label.slice(8)) - Number(b.label.slice(8)));
  return { names, filled: filled.map((n) => n.label) };
}

/**
 * How sure a "sounds like" suggestion is, in words for people and for the analysis: `strong` from the score that even
 * someone the meeting did not expect needs (MATCH_RULES.unexpected), `likely` below it.
 */
export function suggestionStrength(score: number): 'strong' | 'likely' {
  return score >= 0.85 ? 'strong' : 'likely';
}

/**
 * One line (part) of a transcript moved to another speaker by the user, when speaker detection got that one part
 * wrong. The transcript file is never changed: readers apply the move when they show the transcript, list its labels
 * or take a voice's clean stretches. A move is bound to the transcript hash it is stored with, like the names, and to
 * the part by its place, its start time and a hash of its words: it applies only while all of them still match.
 */
export interface LineMove {
  /** The part's place among the transcript's `[start → end]` lines, from 0. */
  index: number;
  /** Its start time as written (`00:03:10`). */
  start: string;
  /** `lineTextHash` of its words. */
  text_hash: string;
  /** The label the transcript gives it, and the one it counts for now. */
  from: string;
  to: string;
}

/** As many moved lines as one transcript keeps. */
export const MAX_LINE_MOVES = 500;
const CLOCK = /^\d\d:\d\d:\d\d$/;
const TEXT_HASH = /^[0-9a-f]{8}$/;

/** The moved lines as stored: each part once, a real label on both sides, and never to the label it already has. */
export function parseLineMoves(value: unknown): LineMove[] {
  const seen = new Set<number>();
  return (Array.isArray(value) ? value : []).slice(0, MAX_LINE_MOVES).flatMap((entry) => {
    const o = obj(entry);
    const index = o['index'];
    if (typeof index !== 'number' || !Number.isInteger(index) || index < 0 || index > 100000 || seen.has(index)) return [];
    if (typeof o['start'] !== 'string' || !CLOCK.test(o['start']) || typeof o['text_hash'] !== 'string' || !TEXT_HASH.test(o['text_hash'])) return [];
    if (typeof o['from'] !== 'string' || !SPEAKER_LABEL.test(o['from']) || typeof o['to'] !== 'string' || !SPEAKER_LABEL.test(o['to']) || o['from'] === o['to']) return [];
    seen.add(index);
    return [{ index, start: o['start'], text_hash: o['text_hash'], from: o['from'], to: o['to'] }];
  });
}

/** One part of a transcript as written: its place, times (whole seconds, as the clock shows them), label and words. */
export interface WrittenPart { index: number; start: string; startSeconds: number; endSeconds: number; speaker: string | null; text: string; head: string }

const seconds = (clock: string) => clock.split(':').reduce((total, part) => total * 60 + Number(part), 0);

/**
 * The parts of a transcript, by the grammar the page uses too (utils/transcriptTurns.ts): every header is a part, an
 * unlabelled one or one a file named otherwise has no `speaker` and cannot be moved.
 */
export function writtenParts(markdown: string): WrittenPart[] {
  return (transcriptTurnList(markdown) ?? []).map((t) => ({
    index: t.index, start: t.start, startSeconds: seconds(t.start), endSeconds: seconds(t.end), speaker: speakerLabelOf(t.who), text: t.text, head: t.head,
  }));
}

/** The moves that still fit the text: the part at that place, with that start, those words and that label. */
export function liveMoves(parts: readonly WrittenPart[], moves: readonly LineMove[]): LineMove[] {
  return moves.filter((m) => {
    const p = parts[m.index];
    return Boolean(p && p.start === m.start && p.speaker === m.from && lineTextHash(p.text) === m.text_hash);
  });
}

/** A transcript's text or its parts, parsed once: every helper below takes either, so one request parses it once. */
export type TranscriptText = string | readonly WrittenPart[];
const partsOf = (text: TranscriptText): readonly WrittenPart[] => (typeof text === 'string' ? writtenParts(text) : text);
const labelsOf = (parts: readonly WrittenPart[]) => new Set(parts.flatMap((p) => (p.speaker ? [p.speaker] : [])));

/**
 * The labels a transcript has once its moved lines count: its own (needed to move a line back), and any a line was
 * moved to (a new speaker). A label may have no line counting for it now: see `attributedLabels`.
 */
export function labelsWithMoves(text: TranscriptText, moves: readonly LineMove[]): Set<string> {
  const parts = partsOf(text);
  const labels = labelsOf(parts);
  for (const m of liveMoves(parts, moves)) labels.add(m.to);
  return labels;
}

/** The speakers some line counts for now, once the moves count, in order of their first line. What readers list. */
export function attributedLabels(text: TranscriptText, moves: readonly LineMove[]): string[] {
  const parts = partsOf(text);
  const to = new Map(liveMoves(parts, moves).map((m) => [m.index, m.to] as const));
  return [...new Set(parts.flatMap((p) => { const who = to.get(p.index) ?? p.speaker; return who ? [who] : []; }))];
}

/** The clock is in whole seconds: a moved part's time is taken this much wider on both sides, never narrower. */
const MOVED_MARGIN_SECONDS = 1;
/** As in transcription/voices.ts: a shorter piece says too little about a voice. */
const MIN_PIECE_SECONDS = 1.5;

const spanOf = (p: WrittenPart): [number, number] => [Math.max(0, p.startSeconds - MOVED_MARGIN_SECONDS), p.endSeconds + MOVED_MARGIN_SECONDS];

/** The time spans of the moved lines, per label they were moved away from. */
export function movedSpans(text: TranscriptText, moves: readonly LineMove[]): Map<string, [number, number][]> {
  const parts = partsOf(text);
  const spans = new Map<string, [number, number][]>();
  for (const m of liveMoves(parts, moves)) spans.set(m.from, [...spans.get(m.from) ?? [], spanOf(parts[m.index]!)]);
  return spans;
}

/**
 * The clean stretches of each label once the moved lines count: a moved line's time is cut out of the label it was
 * moved away from (what is left must still be long enough to be a sample), and never added to the label it went to:
 * nobody knows that stretch is one voice alone. A label that changed has its seconds counted again.
 */
export function voicesWithMoves(voices: SpeakerVoices['voices'], text: TranscriptText, moves: readonly LineMove[]): SpeakerVoices['voices'] {
  if (!moves.length) return voices;
  const spans = movedSpans(text, moves);
  return voices.map((v) => {
    const cut = spans.get(v.label);
    if (!cut?.length) return v;
    let pieces = v.intervals.map(([a, b]): [number, number] => [a, b]);
    for (const [s, e] of cut) {
      pieces = pieces.flatMap(([a, b]): [number, number][] => (e <= a || s >= b ? [[a, b]] : [...(s > a ? [[a, s] as [number, number]] : []), ...(e < b ? [[e, b] as [number, number]] : [])]));
    }
    const intervals = pieces.filter(([a, b]) => b - a >= MIN_PIECE_SECONDS);
    if (intervals.length === v.intervals.length && intervals.every(([a, b], i) => a === v.intervals[i]![0] && b === v.intervals[i]![1])) return v;
    const total = Math.round(intervals.reduce((s, [a, b]) => s + (b - a), 0) * 100) / 100;
    return { label: v.label, intervals, seconds: total };
  });
}

/** Whether a moved line's time overlaps a label's clean stretches as they were stored (before the move counted). */
export function moveTouchesVoice(voices: SpeakerVoices['voices'], text: TranscriptText, move: Pick<LineMove, 'index' | 'from'>): boolean {
  const p = partsOf(text)[move.index];
  if (!p) return false;
  const [s, e] = spanOf(p);
  return (voices.find((v) => v.label === move.from)?.intervals ?? []).some(([a, b]) => s < b && e > a);
}

/**
 * What a move request names: the part as the page saw it, where it goes (a label, or `new` for a new speaker), and
 * `moves_revision`, the `movesRevision` of the moves the page saw: a request made on older moves (an Undo from another
 * window, a retry after a lost answer) is refused instead of undoing someone else's change.
 */
export interface LineMoveRequest { part: { index: number; start: string; text_hash: string }; to: string; moves_revision: string }

/** A move request, checked before anything is read: refused when it is not one. */
export function parseLineMoveRequest(body: unknown): LineMoveRequest | string {
  const o = obj(body);
  const part = obj(o['part']);
  const index = part['index'];
  if (typeof index !== 'number' || !Number.isInteger(index) || index < 0 || index > 100000) return 'Invalid line: its place in the transcript';
  if (typeof part['start'] !== 'string' || !CLOCK.test(part['start']) || typeof part['text_hash'] !== 'string' || !TEXT_HASH.test(part['text_hash'])) return 'Invalid line: its start time and words';
  const to = o['to'];
  if (typeof to !== 'string' || (to !== 'new' && !SPEAKER_LABEL.test(to))) return 'Invalid speaker: a label like Speaker 2, or new';
  const revision = o['moves_revision'];
  if (typeof revision !== 'string' || !TEXT_HASH.test(revision)) return 'Invalid moves_revision: the moved lines the page saw';
  return { part: { index, start: part['start'], text_hash: part['text_hash'] }, to, moves_revision: revision };
}

/**
 * The moves after one more: the line goes to `to` (a label the transcript has with its moves, or `new`, one more than
 * the highest), or back to its own label, which takes its move back. Refused as stale (409) when the line or the moves
 * changed since the page saw them, or as wrong (400).
 */
export function withLineMove(text: TranscriptText, moves: readonly LineMove[], request: LineMoveRequest): { moves: LineMove[]; from: string; to: string } | { stale: string } | { invalid: string } {
  const parts = partsOf(text);
  const part = parts[request.part.index];
  if (!part || part.start !== request.part.start || lineTextHash(part.text) !== request.part.text_hash) return { stale: 'This line changed meanwhile; look again' };
  if (movesRevision(moves) !== request.moves_revision) return { stale: 'The speakers of this transcript changed meanwhile; look again' };
  if (!part.speaker) return { invalid: 'This line has no speaker to move from' };
  const live = liveMoves(parts, moves);
  const labels = labelsWithMoves(parts, live);
  let to = request.to;
  if (to === 'new') {
    const highest = Math.max(0, ...[...labels].map((l) => Number(l.slice(8))));
    if (highest >= 999) return { invalid: 'This transcript has no room for another speaker' };
    to = `Speaker ${highest + 1}`;
  } else if (!labels.has(to)) return { invalid: `This transcript has no ${to}` };
  const others = live.filter((m) => m.index !== part.index);
  const next = to === part.speaker ? others : [...others, { index: part.index, start: part.start, text_hash: lineTextHash(part.text), from: part.speaker, to }];
  if (next.length > MAX_LINE_MOVES) return { invalid: `At most ${MAX_LINE_MOVES} lines can be moved in one transcript` };
  return { moves: next.sort((a, b) => a.index - b.index), from: part.speaker, to };
}

/** The names that still have a label: a label only a move made goes with its last line, and so does its name. */
export function namesWithLines(names: readonly SpeakerName[], text: TranscriptText, moves: readonly LineMove[]): SpeakerName[] {
  const labels = labelsWithMoves(text, moves);
  return names.filter((n) => labels.has(n.label));
}

/**
 * The names after a move: first only those of labels the transcript has before it (a name an older version left for a
 * label whose move it lost never passes to a new speaker given the same label), then only those it still has after.
 */
export function namesAfterMove(names: readonly SpeakerName[], text: TranscriptText, before: readonly LineMove[], after: readonly LineMove[]): SpeakerName[] {
  const parts = partsOf(text);
  return namesWithLines(namesWithLines(names, parts, before), parts, after);
}

/**
 * What the moves do to the voices detected for the transcript: `silent`, labels left without clean speech of their own
 * (their voice cannot be remembered from it any more), and `touched`, labels a moved line's time overlaps (a "sounds
 * like" suggestion made for them may rest on that line, so it is not offered). The text is parsed once.
 */
export function moveEffects(voices: SpeakerVoices['voices'], text: TranscriptText, moves: readonly LineMove[]): { silent: string[]; touched: string[] } {
  const parts = partsOf(text);
  const live = liveMoves(parts, moves);
  const after = voicesWithMoves(voices, parts, live);
  const silent = voices.filter((v, i) => v.intervals.length > 0 && after[i]!.intervals.length === 0).map((v) => v.label);
  const touched = [...new Set(live.filter((m) => moveTouchesVoice(voices, parts, m)).map((m) => m.from))];
  return { silent, touched };
}
