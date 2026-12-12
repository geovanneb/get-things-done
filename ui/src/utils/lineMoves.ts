import type { LineMove } from '@/types';

/**
 * Lines of a transcript moved to another speaker by the user (see LineMove in server/src/services/speakerData.ts).
 * The transcript file is never changed: the page applies the moves when it shows the lines and lists the speakers.
 */

/** The same short hash of a line's words as the server's `lineTextHash` (FNV-1a, 32 bits, spaces collapsed). */
export function lineTextHash(text: string): string {
  const s = text.trim().replace(/\s+/g, ' ');
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

/** A line as the page sends it when moving it: its place, its start time and the hash of its words. */
export interface LineRef { index: number; start: string; text_hash: string }

/** A line of the transcript once its move counts: `moved` is the label the transcript gives it, when it was moved. */
export type MovedPart<P extends { time: string; speaker?: string; text: string }> = P & { index: number; moved?: string };

/** The line's reference for a move request. */
export function lineRef(part: { index: number; time: string; text: string }): LineRef {
  return { index: part.index, start: part.time, text_hash: lineTextHash(part.text) };
}

/**
 * The parts with the moves applied, each with its place in the transcript. A move applies only while the part at its
 * place still has that start, those words and that label; any other is ignored, never guessed.
 */
export function applyLineMoves<P extends { time: string; speaker?: string; text: string }>(parts: readonly P[], moves: readonly LineMove[] = []): MovedPart<P>[] {
  const byIndex = new Map(moves.map((m) => [m.index, m] as const));
  return parts.map((p, index) => {
    const m = byIndex.get(index);
    if (m && p.speaker === m.from && p.time === m.start && lineTextHash(p.text) === m.text_hash) return { ...p, index, speaker: m.to, moved: m.from };
    return { ...p, index };
  });
}

/** `Speaker 2` before `Speaker 10`. */
export const labelOrder = (a: string, b: string) => Number(a.replace(/\D/g, '')) - Number(b.replace(/\D/g, ''));

/** Where a line can go: every other speaker of the transcript (with its name, when it has one), then a new speaker. */
export function moveTargets(labels: readonly string[], current: string, names: readonly { label: string; name: string }[]): { value: string; label: string }[] {
  return [...new Set(labels)].filter((l) => l !== current).sort(labelOrder).map((l) => {
    const name = names.find((n) => n.label === l)?.name;
    return { value: l, label: name ? `${name} (${l})` : l };
  });
}

/** The labels that appear on the lines, in order of first appearance. */
export function labelsOfLines(parts: readonly { speaker?: string }[]): string[] {
  return [...new Set(parts.flatMap((p) => (p.speaker ? [p.speaker] : [])))];
}
