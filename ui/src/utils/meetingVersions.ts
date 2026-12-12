import type { Translate } from '../../../server/src/i18n/messages';
import type { MeetingDetail, MeetingSource } from '@/types';

/**
 * Transcribe again and Find speakers again (#481) of a reviewed meeting, in the page's words. Pure, so it is tested
 * without React.
 */

/** The speaker model's id, as the server names it. */
export const SPEAKER_MODEL_ID = 'speaker-detection';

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
  // The speaker model makes no transcription: a version with it was made by Find speakers again, also when a page or
  // dashboard that knows no `only_speakers` saved it without the mark.
  if (v.made_from === 'transcription') return v.only_speakers || v.model === SPEAKER_MODEL_ID ? t('meetingVersions.speakersFoundAgain', { when }) : `${names[v.model ?? ''] ?? v.model}, ${when}`;
  if (v.made_from === 'correction') return t('meetingVersions.correctedIn', { correction: v.correction, when });
  return t('meetingVersions.asReviewed', { when });
}

/** The body of Find speakers again for the version shown: a version chosen elsewhere since is refused, never relabelled. */
export function findSpeakersBody(file: string, versions: Pick<Version, 'id' | 'current'>[]): { file: string; only: 'speakers'; version?: string } {
  const shown = versions.find((v) => v.current)?.id;
  return { file, only: 'speakers', ...(shown ? { version: shown } : {}) };
}

/** Why Find speakers again failed, in the interface language when the reason is known. */
export function speakersFailure(t: Translate, transcription: Pick<Transcription, 'reason' | 'error'>): string {
  switch (transcription.reason) {
    case 'no_clear_voice': return t('meetingVersions.reasonNoClearVoice');
    case 'speaker_model': return t('meetingVersions.downloadTheSpeakerModelFirst');
    case 'too_long': return t('meetingVersions.tooLongForSpeakerDetection');
    case 'changed': return t('meetingVersions.reasonChanged');
    case 'not_this_recording': return t('meetingVersions.reasonNotThisRecording');
    case 'failed': return t('meetingVersions.reasonFailed');
    default: return transcription.error ?? t('meetingVersions.itFailed');
  }
}

/** The text of the notice of a request that waits or runs. Find speakers again works on the transcript shown. */
export function transcriptionBody(t: Translate, transcription: Pick<Transcription, 'status' | 'only_speakers'>): string {
  if (transcription.status !== 'running') return t('meetingVersions.itStartsWhenTheMeetings');
  return transcription.only_speakers ? t('meetingVersions.whenItIsDoneSpeakers') : t('meetingVersions.whenItIsDoneIt');
}

/** Why Find speakers again is shown but cannot start now, in the user's words; null when it can. */
export function findSpeakersBlocked(t: Translate, source: Pick<MeetingSource, 'speakers_again_blocked'>): string | null {
  if (source.speakers_again_blocked === 'speaker_model') return t('meetingVersions.downloadTheSpeakerModelFirst');
  if (source.speakers_again_blocked === 'too_long') return t('meetingVersions.tooLongForSpeakerDetection');
  return null;
}

/** What Stop or Dismiss says once it worked, and when it did not. */
export function stopToasts(t: Translate, transcription: Pick<Transcription, 'status'> | null): { done: string; failed: string } {
  return { done: transcription?.status === 'failed' ? t('meetingVersions.dismissed') : t('meetingVersions.stoppedNothingKept'), failed: t('meetingVersions.couldNotStop') };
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
