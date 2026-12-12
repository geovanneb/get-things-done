import type { VoiceToLearn } from '@/types';

/**
 * Voices to learn: the server lists one item per person, from their newest meeting whose recording can still teach
 * their voice. "Not now" hides a person until a newer meeting of theirs comes in: the same recording moving into a
 * meeting's folder, transcribed again, or an older meeting coming first never brings them back.
 */

/** The newest meeting a person was put off at: by its date, then its id, as the server orders meetings. */
export interface NotNow { date: string; meeting: string }
export type NotNowMap = Readonly<Record<string, NotNow>>;

type Ordered = Pick<VoiceToLearn, 'meeting_date' | 'meeting'>;

/** Whether `a` comes after the meeting a person was put off at. */
export const newerThan = (a: Ordered, mark: NotNow): boolean => a.meeting_date > mark.date || (a.meeting_date === mark.date && a.meeting > mark.meeting);

/** The mark a "Not now" leaves for the item shown. */
export const notNowMark = (item: Ordered): NotNow => ({ date: item.meeting_date, meeting: item.meeting });

/** The people to show, newest meeting first (ties: the higher meeting id, as the server): none put off since. */
export function visibleVoices(items: readonly VoiceToLearn[], notNow: NotNowMap = {}): VoiceToLearn[] {
  return items
    .filter((i) => { const mark = notNow[i.ref]; return !mark || newerThan(i, mark); })
    .sort((a, b) => b.meeting_date.localeCompare(a.meeting_date) || b.meeting.localeCompare(a.meeting));
}

/** Where the row's transcript text is read (for the first words and where to listen) and its recording played. */
export function voiceToLearnUrls(item: Pick<VoiceToLearn, 'meeting' | 'audio_file' | 'transcript_file'>): { transcript: string; audio: string } {
  const id = encodeURIComponent(item.meeting);
  return {
    transcript: item.transcript_file ? `/api/meeting-queue/${id}/transcripts/${encodeURIComponent(item.transcript_file)}` : `/api/meetings/${id}/text/${encodeURIComponent(item.audio_file)}`,
    audio: `/api/meetings/${id}/audio/${encodeURIComponent(item.audio_file)}`,
  };
}

/** Per workspace: stakeholder ids repeat across workspaces. */
const keyFor = (workspace: string) => `gtd:voices-to-learn:not-now:${workspace}`;
const MAX_PEOPLE = 200;
const MARK = /^\d{4}-\d{2}-\d{2}$|^$/;

/** The people this viewer put off in this workspace, in this browser. Empty when storage cannot be read. */
export function readNotNow(workspace: string): NotNowMap {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(keyFor(workspace)) ?? '{}');
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
    const out: Record<string, NotNow> = {};
    for (const [ref, v] of Object.entries(raw as Record<string, unknown>)) {
      const m = (v && typeof v === 'object' ? v : {}) as Record<string, unknown>;
      if (typeof m['date'] === 'string' && MARK.test(m['date']) && typeof m['meeting'] === 'string') out[ref] = { date: m['date'], meeting: m['meeting'] };
    }
    return out;
  } catch {
    return {};
  }
}

/** Puts a person off until a newer meeting, in this browser; the newest marks are kept when the list grows long. */
export function saveNotNow(workspace: string, map: NotNowMap, item: Pick<VoiceToLearn, 'ref'> & Ordered): NotNowMap {
  const next = { ...map, [item.ref]: notNowMark(item) };
  const kept = Object.fromEntries(Object.entries(next).sort(([, a], [, b]) => b.date.localeCompare(a.date)).slice(0, MAX_PEOPLE));
  try { localStorage.setItem(keyFor(workspace), JSON.stringify(kept)); } catch { /* private mode: asked again next time */ }
  return kept;
}
