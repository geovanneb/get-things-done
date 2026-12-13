import type { Translate } from '../../../server/src/i18n/messages';
import type { MeetingUpgradeSkip } from '@/types';

/** What a file left by an older meeting's upgrade is itself: the sentence names it, not the row it is shown on. */
export type UpgradeFileKind = 'transcript' | 'notes' | 'recording';

/** Why a file of an older meeting stayed in its update when the meeting got its own folder, in one plain sentence. */
export function upgradeSentence(t: Translate, kind: UpgradeFileKind, reason: MeetingUpgradeSkip): string {
  switch (reason) {
    case 'changed': return t(kind === 'recording' ? 'meetingDetail.upgradeChangedRecording' : kind === 'notes' ? 'meetingDetail.upgradeChangedNotes' : 'meetingDetail.upgradeChangedTranscript');
    case 'no_room': return t('meetingDetail.upgradeNoRoom');
    case 'stopped': return t('meetingDetail.upgradeStopped');
    case 'shared': return t('meetingDetail.upgradeShared');
    case 'unsafe': return t('meetingDetail.upgradeUnsafe');
    default: return t('meetingDetail.upgradeUnverified');
  }
}

/** The sentences for one Files row, each once. */
export function rowSentences(t: Translate, skipped: { file: string; kind?: UpgradeFileKind; reason: MeetingUpgradeSkip }[], row: { file: string; kind: string }): string[] {
  const fallback: UpgradeFileKind = row.kind === 'recording' ? 'recording' : row.kind === 'notes' ? 'notes' : 'transcript';
  return [...new Set(skipped.filter((x) => x.file === row.file).map((x) => upgradeSentence(t, x.kind ?? fallback, x.reason)))];
}

/** Where deleting an update says its files go: its folder alone, or with its meetings' folders, as whole sentences. */
export function deleteFolderMessage(t: Translate, values: { msg: string; onlyCopy: string; folders: boolean }): string {
  return values.folders
    ? t('updateDetail.folderAndMeetingFoldersToTrash', { msg: values.msg, onlyCopy: values.onlyCopy })
    : t('updateDetail.folderToTrash', { msg: values.msg, onlyCopy: values.onlyCopy });
}

/**
 * The next step to remember voices on an upgraded older meeting whose speaker stretches were not kept: `transcribe_again`
 * when its recording is in the meeting's folder (Transcribe again with speaker detection makes them), `after_copy` while
 * the recording waits for disk room to be copied there, null otherwise (a newer meeting, stretches kept, or no audio).
 */
export function voiceNextStep(input: {
  upgrade: { state: 'pending' } | { state: 'done'; skipped: { file: string; reason: MeetingUpgradeSkip }[] } | null | undefined;
  original: { file: string; audio_kept: boolean; timings: boolean } | null;
  source: { retranscribable?: boolean } | undefined;
}): 'transcribe_again' | 'after_copy' | null {
  const { upgrade, original, source } = input;
  if (upgrade?.state !== 'done' || !original || original.timings) return null;
  if (original.audio_kept && source?.retranscribable) return 'transcribe_again';
  if (!original.audio_kept && upgrade.skipped.some((x) => x.file === original.file && x.reason === 'no_room')) return 'after_copy';
  return null;
}

/** Releasing an update's kept files: what goes, and, when its meetings have their own copies, that those stay. */
export function releaseMessage(t: Translate, meetingCopies: boolean): string {
  return [t('updateDetail.theRecordStaysThisCannot'), meetingCopies ? t('updateDetail.meetingsKeepTheirCopies') : ''].filter(Boolean).join(' ');
}
