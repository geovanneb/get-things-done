import type { Translate } from '../../../server/src/i18n/messages';
import type { MeetingUpgradeSkip } from '@/types';

/** What a file left by an older meeting's upgrade is itself: the sentence names it, not the row it is shown on. */
export type UpgradeFileKind = 'transcript' | 'notes' | 'recording';

/** Why a file of an older meeting stayed in its update when the meeting got its own folder, in one plain sentence. */
export function upgradeSentence(t: Translate, kind: UpgradeFileKind, reason: MeetingUpgradeSkip): string {
  switch (reason) {
    case 'changed': return t(kind === 'recording' ? 'meetingDetail.upgradeChangedRecording' : kind === 'notes' ? 'meetingDetail.upgradeChangedNotes' : 'meetingDetail.upgradeChangedTranscript');
    case 'no_room': return t('meetingDetail.upgradeNoRoom');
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
