/**
 * The turn lines of a readable transcript, one grammar for the server and the page (the page imports this file): a
 * header `#3 [00:00:10 → 00:00:14] Speaker 2` (the number and the speaker are optional; a WebVTT copy may name a
 * speaker, or write `(no speaker label)`), followed by the words indented by two spaces. Every header is a part of its
 * own, labelled or not, so a part's place (`index`) is the same wherever it is counted. Pure: no imports.
 */

export const NO_SPEAKER_LABEL = '(no speaker label)';
const HEADER = /^(?:#(\d+) )?\[(\d\d:\d\d:\d\d) → (\d\d:\d\d:\d\d)\](?: (.+))?$/;
const LABEL = /^Speaker \d{1,3}$/;

export interface TurnHeader {
  /** The `#N` it is written with, when it has one. */
  number: number | null;
  start: string;
  end: string;
  /** What follows the times as written: `Speaker 2`, a name, `(no speaker label)`, or null for nothing. */
  who: string | null;
  /** The header as written, without the speaker: `#3 [00:00:10 → 00:00:14]`. */
  head: string;
}

export function parseTurnHeader(line: string): TurnHeader | null {
  const m = HEADER.exec(line);
  if (!m) return null;
  const who = m[4]?.trim() || null;
  return { number: m[1] ? Number(m[1]) : null, start: m[2]!, end: m[3]!, who, head: line.slice(0, line.indexOf(']') + 1) };
}

/** The speaker label of a header (`Speaker 2`), or null for an unlabelled part or a speaker a file named otherwise. */
export const speakerLabelOf = (who: string | null): string | null => (who && LABEL.test(who) ? who : null);

/** How often a transcript was parsed, for tests that check one request parses it once. */
export const turnListStats = { parses: 0 };

/** A part: its place among all the transcript's headers (from 0), its header, and its words joined by spaces. */
export interface Turn extends TurnHeader { index: number; text: string }

/**
 * The parts of a transcript: inside its ```text fence when it has one, else the whole text. `strict`: null for any
 * other line inside the fence (the page then shows the text as it is) instead of skipping it.
 */
export function transcriptTurnList(markdown: string, strict = false): Turn[] | null {
  turnListStats.parses++;
  const all = markdown.split(/\r?\n/);
  const open = all.findIndex((line) => /^`{3,}text$/.test(line));
  let lines = all;
  if (open >= 0) {
    const fence = all[open]!.slice(0, -'text'.length);
    const close = all.indexOf(fence, open + 1);
    if (close < 0) return strict ? null : [];
    lines = all.slice(open + 1, close);
  } else if (strict) return null;
  const turns: Turn[] = [];
  for (const line of lines) {
    const header = parseTurnHeader(line);
    const last = turns[turns.length - 1];
    if (header) turns.push({ ...header, index: turns.length, text: '' });
    else if (line.startsWith('  ') && last) last.text += (last.text ? ' ' : '') + line.trim();
    else if (strict && line.trim()) return null;
  }
  return turns;
}

/**
 * A short hash of a part's words (FNV-1a, 32 bits, over the text with its spaces collapsed): only to tell that the part
 * at a place is still the one moved; the transcript's own hash is what binds a move to its text.
 */
export function lineTextHash(text: string): string {
  const s = text.trim().replace(/\s+/g, ' ');
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

/**
 * A short fingerprint of a transcript's moved lines as stored (each line, where it was and where it went): a move
 * request carries the one the page saw, so a request made on older moves is refused, never applied over newer ones.
 */
export function movesRevision(moves: readonly { index: number; start: string; text_hash: string; from: string; to: string }[]): string {
  return lineTextHash([...moves].sort((a, b) => a.index - b.index).map((m) => `${m.index}|${m.start}|${m.text_hash}|${m.from}|${m.to}`).join('\n'));
}
