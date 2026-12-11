/**
 * Who speaks in a transcript, as data the queue and the meeting folders share: the names a user gave, the stretches
 * where each speaker speaks alone (times only), and "sounds like" suggestions from remembered voices. Pure parsing.
 */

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
