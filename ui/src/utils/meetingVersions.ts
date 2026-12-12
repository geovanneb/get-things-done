import type { Translate } from '../../../server/src/i18n/messages';
import type { MeetingDetail, MeetingSource } from '@/types';

/**
 * Transcribe again and Find speakers again (#481) of a reviewed meeting, in the page's words. Pure, so it is tested
 * without React.
 */

type Version = MeetingDetail['versions'][number];
type Transcription = NonNullable<MeetingDetail['transcription']>;

/** Find speakers again is offered for a recording whose shown transcript was made from it, while nothing else runs. */
export function canFindSpeakersAgain(source: Pick<MeetingSource, 'speakers_again' | 'retranscribable'>, detail: Pick<MeetingDetail, 'versions'>, deleted: boolean): boolean {
  return Boolean(source.retranscribable && source.speakers_again) && detail.versions.length > 0 && !deleted;
}

/** Where Stop or Dismiss goes: it names the request the page showed, so a newer one is never stopped in its place. */
export function stopTranscriptionUrl(meetingId: string, transcription: Pick<Transcription, 'request'> | null | undefined): string {
  const base = `/api/meetings/${encodeURIComponent(meetingId)}/transcriptions`;
  return transcription?.request ? `${base}?request=${encodeURIComponent(transcription.request)}` : base;
}

/** The line under a version: what made it and when. */
export function versionLine(t: Translate, v: Pick<Version, 'made_from' | 'model' | 'correction' | 'only_speakers'>, names: Record<string, string>, when: string): string {
  if (v.made_from === 'transcription') return v.only_speakers ? t('meetingVersions.speakersFoundAgain', { when }) : `${names[v.model ?? ''] ?? v.model}, ${when}`;
  if (v.made_from === 'correction') return t('meetingVersions.correctedIn', { correction: v.correction, when });
  return t('meetingVersions.asReviewed', { when });
}

/** The title of the notice of a request that waits, runs or failed. */
export function transcriptionTitle(t: Translate, transcription: Pick<Transcription, 'status' | 'only_speakers'>, model: string, progress: string): string {
  if (transcription.only_speakers) {
    if (transcription.status === 'failed') return t('meetingVersions.speakersWereNotFoundAgain');
    return transcription.status === 'running' ? t('meetingVersions.findingSpeakersAgain', { progress }) : t('meetingVersions.waitingToFindSpeakersAgain');
  }
  if (transcription.status === 'failed') return t('meetingVersions.theNewTranscriptionWasNot');
  return transcription.status === 'running' ? t('meetingVersions.transcribingAgainWith', { model, progress }) : t('meetingVersions.waitingToTranscribeAgainWith', { model });
}
