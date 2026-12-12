import { speakerOf, type SpeakerTurn } from './parts';

/**
 * Find speakers again (#481): new `Speaker N` labels on the lines of a transcript this app made from a recording, from
 * a new speaker detection of the same audio. Only the labels change: every line of what was said stays as it was.
 */

/** The line of a transcript's header that says how speakers were told apart (see audioTranscriptMarkdown). */
export function speakersLine(voices: number, note: string | null): string {
  return voices
    ? `- ${voices} ${voices === 1 ? 'voice' : 'voices'} told apart. Speaker 1 and so on are labels for this recording, not names; a part without one is not clear.`
    : `- Speakers are not told apart${note ? ` (${note})` : ''}: each part is what was said, in order.`;
}

/** Longest recording whose speakers are looked for: the speakers job holds its audio in memory whole. */
export const MAX_SPEAKER_SECONDS = 4 * 3600;

/** A transcript's length as its header says it (`- Length: hh:mm:ss`), in seconds; null when it does not say. */
export function transcriptSeconds(markdown: string): number | null {
  const m = /^- Length: (\d\d):(\d\d):(\d\d),/m.exec(markdown);
  return m ? Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) : null;
}

/** Added to the header of a relabelled transcript, once. */
export const FOUND_AGAIN_LINE = '- Speakers were found again later: the words are those of the transcript before, only the labels changed.';

const SPEAKERS_LINE = /^- (?:\d+ voices? told apart\. .*|Speakers are not told apart.*)$/;
const PART_LINE = /^#(\d+) \[(\d\d):(\d\d):(\d\d) → (\d\d):(\d\d):(\d\d)\](?: Speaker \d{1,3})?$/;
const FENCE = /^(`{3,})text$/;

/**
 * The recording's SHA-256 a transcript says it was made from on this computer, or null for any other transcript
 * (a WebVTT copy, notes, a transcript from elsewhere).
 */
export function transcriptSource(markdown: string): string | null {
  const m = /^Made on this computer from the recording `[^`\n]+` with .*Source SHA-256: `([0-9a-f]{64})`\.$/m.exec(markdown);
  return m ? m[1]! : null;
}

/** Where the fenced body of a transcript is, as line numbers (exclusive of the fences); null when there is none. */
function body(lines: string[]): { from: number; to: number } | null {
  const open = lines.findIndex((l) => FENCE.test(l));
  if (open < 0) return null;
  const fence = FENCE.exec(lines[open]!)![1]!;
  const close = lines.findIndex((l, i) => i > open && l === fence);
  return close < 0 ? null : { from: open + 1, to: close };
}

/** The number of parts (lines `#N [start → end]`) in a transcript's body. */
export function transcriptParts(markdown: string): number {
  const lines = markdown.split('\n');
  const b = body(lines);
  return b ? lines.slice(b.from, b.to).filter((l) => PART_LINE.test(l)).length : 0;
}

/**
 * A part's time as the speakers are judged on it. The transcript keeps whole seconds (rounded down), so each end is read
 * as the middle of the second it may lie in; a part within one second covers that second.
 */
export function partSpan(start: number, end: number): { start: number; end: number } {
  return end > start ? { start: start + 0.5, end: end + 0.5 } : { start, end: start + 1 };
}

/**
 * The transcript with each part's label from `turns`: who speaks in it when that is clear (`speakerOf`, as a
 * transcription decides it), numbered as the transcript meets them, so it begins with Speaker 1. Lines of what was
 * said, and every other line of the body, stay exactly as they were. `labels`: which voice of `turns` became which
 * Speaker N. Null when the text is not a transcript with parts.
 */
export function relabelTranscript(markdown: string, turns: readonly SpeakerTurn[]): { markdown: string; labels: [number, number][]; labelled: number } | null {
  const lines = markdown.split('\n');
  const b = body(lines);
  if (!b) return null;
  const shown = new Map<number, number>();
  let parts = 0;
  let labelled = 0;
  for (let i = b.from; i < b.to; i++) {
    const m = PART_LINE.exec(lines[i]!);
    if (!m) continue;
    parts++;
    const [h1, m1, s1, h2, m2, s2] = m.slice(2, 8).map(Number) as [number, number, number, number, number, number];
    const span = partSpan(h1 * 3600 + m1 * 60 + s1, h2 * 3600 + m2 * 60 + s2);
    const voice = speakerOf(span.start, span.end, turns);
    if (voice && !shown.has(voice)) shown.set(voice, shown.size + 1);
    const speaker = voice ? shown.get(voice) : undefined;
    if (speaker) labelled++;
    lines[i] = `${lines[i]!.replace(/ Speaker \d{1,3}$/, '')}${speaker ? ` Speaker ${speaker}` : ''}`;
  }
  if (!parts) return null;
  // The header says how many voices there are now, and that only the labels changed.
  for (let i = 0; i < b.from; i++) {
    if (!SPEAKERS_LINE.test(lines[i]!)) continue;
    lines[i] = speakersLine(shown.size, shown.size ? null : 'no voice was clear enough');
    if (!lines.slice(0, b.from).includes(FOUND_AGAIN_LINE)) lines.splice(i + 1, 0, FOUND_AGAIN_LINE);
    break;
  }
  return { markdown: lines.join('\n'), labels: [...shown], labelled };
}
