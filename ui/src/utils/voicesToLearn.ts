import { namingSourceKey } from './speakerLabels';
import type { VoiceToLearn } from '@/types';

/**
 * Voices to learn: one row per person, from their most recent meeting whose recording can still teach their voice,
 * with how many other meetings could too. "Not now" hides a person until a newer meeting of theirs comes in.
 */

export interface VoiceToLearnGroup {
  ref: string;
  name: string;
  /** The meeting the row remembers from: the newest. */
  item: VoiceToLearn;
  /** How many other meetings (not recordings) the person could be learned from. */
  others: number;
}

/** What a "Not now" is for: the person and the source their row showed. */
export const dismissKey = (item: Pick<VoiceToLearn, 'ref' | 'source'>): string => `${item.ref}|${namingSourceKey(item.source)}`;

/** People in the order of their newest meeting, newest first; ties keep the server's order. Dismissed rows are left out. */
export function groupVoicesToLearn(items: readonly VoiceToLearn[], dismissed: ReadonlySet<string> = new Set()): VoiceToLearnGroup[] {
  const sorted = items.map((item, i) => ({ item, i })).sort((a, b) => b.item.meeting_date.localeCompare(a.item.meeting_date) || a.i - b.i).map((x) => x.item);
  const groups = new Map<string, { item: VoiceToLearn; meetings: Set<string> }>();
  for (const item of sorted) {
    const g = groups.get(item.ref);
    if (g) g.meetings.add(item.meeting);
    else groups.set(item.ref, { item, meetings: new Set([item.meeting]) });
  }
  return [...groups.entries()]
    .filter(([, g]) => !dismissed.has(dismissKey(g.item)))
    .map(([ref, g]) => ({ ref, name: g.item.name, item: g.item, others: g.meetings.size - 1 }));
}

/** Where the row's transcript text is read (for the first words and where to listen) and its recording played. */
export function voiceToLearnUrls(item: Pick<VoiceToLearn, 'meeting' | 'audio_file' | 'transcript_file'>): { transcript: string; audio: string } {
  const id = encodeURIComponent(item.meeting);
  return {
    transcript: item.transcript_file ? `/api/meeting-queue/${id}/transcripts/${encodeURIComponent(item.transcript_file)}` : `/api/meetings/${id}/text/${encodeURIComponent(item.audio_file)}`,
    audio: `/api/meetings/${id}/audio/${encodeURIComponent(item.audio_file)}`,
  };
}

const STORAGE_KEY = 'gtd.voicesToLearn.notNow';
const MAX_DISMISSED = 200;

/** The rows this viewer put off, in this browser. Empty when storage cannot be read. */
export function readDismissed(): Set<string> {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '[]');
    return new Set(Array.isArray(raw) ? raw.filter((k): k is string => typeof k === 'string') : []);
  } catch {
    return new Set();
  }
}

/** Remembers a "Not now" in this browser; the newest are kept when the list grows long. */
export function saveDismissed(keys: ReadonlySet<string>): void {
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify([...keys].slice(-MAX_DISMISSED))); } catch { /* private mode: asked again next time */ }
}
