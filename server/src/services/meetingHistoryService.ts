import * as path from 'path';
import * as fsp from 'fs/promises';
import { ContextUpdateService, keepsAudio, keptBeforeFolders, readableText, AUDIO_EXTENSIONS, CORRECTION_KIND, type ContextUpdate, type MeetingRecord, type UpdateStatus } from './contextUpdateService';
import { nudgeLegacyUpgrade } from './legacyMeetingUpgrade';
import { MeetingDigestService } from './meetingDigestService';
import { heldMeetings, importedParts, isMeetingId, isMeetingText, QUEUED_MEETING_ID, recordedHash, retentionStart, reviewState, type HeldMeeting, type RecordLink, type ReviewState } from './meetingLibrary';
import { fileInside, topLevelName, workspaceEntry } from '../utils/files';
import { correctionChain, type ChainState, type CorrectionChain } from './meetingCorrections';
import { MAX_CONVERT_BYTES, sha256 } from '../utils/transcript';
import { meetingFiles, originalSeeds, plainFilesIn, type FolderState, type OriginalSpeakers, type SpeakersFailure, type UpgradeSkip } from './meetingFolder';
import { chooseVersion, dismissOriginalSuggestion, moveOriginalLine, nameOriginalSpeakers, openOriginalSuggestions, openSuggestions, readVersionFile, requestIdentity, requestTranscription, speakersAgainCheck } from './meetingVersions';
import type { FolderVersion } from './meetingFolder';
import { attributedLabels, liveMoves, voicesWithMoves, writtenParts, type LineMove, type SpeakerName, type SpeakerSuggestion } from './speakerData';
import { CATALOG, runnableModel, SPEAKER_MODEL, TranscriptionModelService } from './transcriptionModels';
import { suggestibleRefs } from './voiceprints/eligible';
import { WorkspaceService } from './workspace';
import { reviewOriginals } from './reviewSpeakers';
import { lapsedFiles, readRetention, temporaryFiles } from './voiceRetention';
import { settleFolder } from './voiceRecordings';
import { MAX_QUERY, MIN_QUERY, queryWords, searchMeeting, type SearchHit } from './meetingSearch';

/**
 * The Meetings history: every meeting a context update holds (digests and updates imported by hand), read from what the
 * updates already record. Reading never changes anything; keeping, deleting and restoring go through the context update
 * service, which owns update.md. Queued meetings come from the meeting queue as before.
 */

export interface HistoryMeeting {
  /** Use it as a link only when `linkable`: see HeldMeeting.linkable. */
  id: string;
  /** Its id is final: the API answers for it and other features may link to it. False for a record-only meeting until its update is done. */
  linkable: boolean;
  /** Provisional while its update is reviewed, final once it is done. See ReviewState. */
  review_state: ReviewState;
  /**
   * `linked`: a record is shown as this meeting's. `ambiguous`: its update has records, but which one is this meeting's
   * is not certain, so none is shown as its own. `none`: no record (not analyzed yet, or none was written).
   */
  record_state: 'linked' | 'ambiguous' | 'none';
  update_id: string;
  origin: HeldMeeting['origin'];
  title: string;
  meeting_date: string;
  /** Who the record lists as attendees: the reviewed account, not who was expected. */
  people: string[];
  /** The stakeholders (STK-/GRP-) among those attendees, by ref; never `me`, never a name match. */
  attendee_refs: string[];
  /** The shown record's own meeting date, empty when the record has none (never a fallback such as the update's date). */
  record_date: string;
  recorded: boolean;
  update: { id: string; title: string; status: UpdateStatus; created_at: string; analyzed_at: string | null; applied_at: string | null; context_changed: boolean; keeps_files?: boolean };
  /** `revision` is the record's version: it changes whenever its content does. */
  record: { id: string; revision: string; confirmation: MeetingRecord['confirmation']; confirmed_at: string | null; link: RecordLink | null } | null;
  /**
   * Whose record is shown: the original update's, or a correction's once one counts. The files are always
   * `update_id`'s: keep, delete, restore and retention stay with it.
   */
  record_owner: { update_id: string; record_id: string } | null;
  /**
   * The record's versions, when it has any beyond the original or one is being made: `corrected`, or `conflict` and
   * `broken`, where the record shown is the last version reached from the original and no correction can build on it.
   */
  correction: { state: ChainState; head_at: string | null; original: { update_id: string; record_id: string }; open: string[]; head_changed?: boolean } | null;
  /** Records in the update that no meeting of it is linked to (a digest analyzed before records named their meeting). */
  unlinked_records: number;
  /** The user keeps it: System cleanup's Meetings rule skips it. */
  kept: boolean;
  /**
   * Its update keeps all its original files (Keep the original files): System cleanup's Meetings rule skips it too, so
   * it has no cleanup date until those files are released.
   */
  update_keeps_files: boolean;
  /** Its text was deleted: in the trash (`in_trash`) or for good. */
  deleted: { at: string; by: 'user' | 'system-cleanup'; in_trash: boolean } | null;
  /** The day its retention counts from (see retentionStart). */
  retention_start: string;
  /** A transcript or notes of it is on this computer now (its current version, or its update's materials). */
  has_text: boolean;
  /** Any file of it is on this computer now, a recording alone included: Open folder has something to show. */
  has_files: boolean;
}

/** A meeting as the list shows it without reading its files (`list({ files: false })`): no `has_text`, `has_files`. */
export type HistoryRow = Omit<HistoryMeeting, 'has_text' | 'has_files'>;

/** One file of a meeting, as the Files tab and the reader show it. */
export interface MeetingSource {
  /** The file in the update's materials. */
  file: string;
  /** Its name as the user added it, without the digest's meeting prefix. */
  name: string;
  kind: 'transcript' | 'recording' | 'notes' | 'file';
  present: boolean;
  /**
   * `present`: here. `unavailable`: not here now but can come back (its meeting is in the trash). `missing`: gone for
   * good (removed when its update was done, deleted for good, or never kept).
   */
  state: 'present' | 'unavailable' | 'missing';
  /** The SHA-256 the update recorded for it; null when none was recorded (a file imported by hand). */
  sha256: string | null;
  /** It can be read here as text (a transcript, notes, or a recording through its transcript), now or when it was present. */
  readable: boolean;
  /** A recording whose audio is here to play (`GET /api/meetings/:id/audio/:file`). False when only its transcript is kept. */
  playable: boolean;
  /** A recording its meeting's folder holds, so it can be transcribed again (only those can). */
  retranscribable: boolean;
  /**
   * Its speakers can be found again (#481): it is retranscribable and the transcript shown now was made from it on this
   * computer, so new labels can go on its lines.
   */
  speakers_again: boolean;
  /**
   * Why Find speakers again is offered but cannot run now: `speaker_model`, the speaker model is not downloaded;
   * `too_long`, the recording is longer than speaker detection takes. Null when it can.
   */
  speakers_again_blocked: 'speaker_model' | 'too_long' | null;
  /** Why it is not here, when it is not. */
  missing: string | null;
  /** The same as a code the page words in its language, where there is one: not kept for lack of room to keep it for voices. */
  missing_code?: 'no_room';
  /** The same reason by code, for the interface language: `missing` stays the English text for older pages. */
  missing_reason: MissingReason | null;
}

/** Why a file of a meeting is not here (see `MeetingSource.missing`). */
export type MissingReason =
  | { code: 'in_trash' | 'deleted' | 'not_in_update' | 'not_kept_recording' | 'not_kept_no_room' }
  | { code: 'removed_when_done'; update_id: string; at: string | null; before_kept: boolean }
  | { code: 'removed_for_voices'; at: string };

const MISSING_TEXT: Record<Exclude<MissingReason['code'], 'removed_when_done' | 'removed_for_voices'>, string> = {
  in_trash: 'Deleted: it is in the trash.',
  deleted: 'Deleted for good.',
  not_in_update: 'It is not in the update any more.',
  not_kept_recording: 'Removed when it went into the digest (Keep recordings is off).',
  not_kept_no_room: 'Removed when it went into the digest: there was not enough room to keep it for remembering voices.',
};

/** The English text of a reason, as `missing` has always said it. */
function missingText(r: MissingReason): string {
  const day = (at: string) => new Date(at).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
  if (r.code === 'removed_for_voices') return `Kept for a while to remember voices; removed on ${day(r.at)}.`;
  if (r.code !== 'removed_when_done') return MISSING_TEXT[r.code];
  return r.at
    ? `Removed when ${r.update_id} was done, on ${day(r.at)}${r.before_kept ? ', before Meetings kept transcripts' : ''}.`
    : `Removed when ${r.update_id} was done.`;
}

export interface MeetingDetail {
  meeting: HistoryMeeting;
  record: MeetingRecord | null;
  /** The update's records when none is linked to this meeting: shown with a note instead of guessing. */
  update_records: { id: string; title: string; meeting_date: string; confirmation: MeetingRecord['confirmation'] }[];
  sources: MeetingSource[];
  /**
   * The versions of its text, when it has a folder of its own: the reviewed one (`v1`) and any made by Transcribe
   * again, with the current one marked. Its record always stays the account of the version it was reviewed from.
   */
  versions: { id: string; at: string; made_from: 'review' | 'transcription' | 'correction'; model: string | null; correction: string | null; current: boolean; speakers: VersionSpeakersView | null;
    /** Made by Find speakers again: the words of `base`, new speaker labels. */
    only_speakers: boolean }[];
  /**
   * Transcribe again (or with `only_speakers`, Find speakers again): waiting, running or failed; null when none.
   * `request`: which request this is, sent back with Stop or Dismiss, so a stale page never stops a newer one.
   */
  transcription: { file: string; model: string; status: 'pending' | 'running' | 'failed'; error: string | null; started_at: string | null; only_speakers: boolean; request: string;
    /** Why Find speakers again failed, as a code the page words itself; null otherwise. */
    reason: SpeakersFailure | null } | null;
  /** The speakers of each recording's original transcript in the reviewed version, to name (see OriginalSpeakersView). */
  originals: OriginalSpeakersView[];
  /**
   * Its recordings kept for a while to remember voices (voiceRetention.ts): until when, or when one was removed and
   * why. Empty when none was kept that way. `removable`: Remove now can remove the ones still kept.
   */
  voice_recordings: { file: string; name: string; until: string | null; removed_at: string | null; why: 'expired' | 'revoked' | 'removed' | 'no_room' | null }[];
  voice_recordings_removable: boolean;
  /**
   * A meeting kept before meeting folders: `pending` while the background job is still to give it its own folder (the
   * old reader works meanwhile), `done` once it tried, with each file it left in the update and why, and `problem` when
   * the meeting as a whole stayed as it was (`blocked`: a folder of it is there already and was left alone; `failed`:
   * copying kept failing). `file` is the row of the Files tab it belongs to. Null for every other meeting.
   */
  upgrade: { state: 'pending' } | { state: 'done'; problem: 'blocked' | 'failed' | null; skipped: { file: string; kind: UpgradeFileKind; reason: UpgradeSkip }[] } | null;
}

/**
 * The speakers of one recording's original transcript in the reviewed version (`v1`): named here for reading that
 * transcript and for remembering voices, apart from the confirmed record. Never a voice itself.
 */
export interface OriginalSpeakersView {
  /** The recording as queued: what a naming request names (`recording`). Not a file to show. */
  recording: string;
  /** The page's source it belongs to: its kept audio, or, without one, its transcript. */
  file: string;
  /** Its kept audio, when there is one. */
  audio: string | null;
  transcript: string;
  transcript_sha256: string;
  /** Every label of the transcript, with how much clean speech each has (only a speaker with some can be remembered). */
  labels: { label: string; seconds: number; can_remember: boolean }[];
  names: SpeakerName[];
  /** Lines moved to another speaker, as they still fit the transcript (see LineMove in speakerData.ts). */
  moves: LineMove[];
  /** Its recording is still kept here. */
  audio_kept: boolean;
  /** Where each speaker speaks alone was kept: without it, Remember voice needs Transcribe again. */
  timings: boolean;
  /** The current version shows this very transcript, so the names belong to the text on the page. */
  shown: boolean;
  /**
   * "Sounds like" suggestions still open from the queue (not for a named label), made with the speaker model in use now;
   * empty otherwise. `model_sha256` goes back with Use.
   */
  suggestions: SpeakerSuggestion[];
  model_sha256: string | null;
  /**
   * Set while the meeting's update waits for its review: the names go to that update (PUT /api/meetings/:id/review-speakers)
   * and reach the meeting's folder when the review is done. Absent on a reviewed meeting's folder.
   */
  review?: { update: string };
  /** While in review: whether the names reach a folder of the meeting's own when the review is done (see reviewSpeakers.ts). */
  folder_expected?: boolean;
  /** While in review: whether names can be saved now, and why not. */
  editable?: boolean;
  blocked?: 'damaged' | 'digest' | null;
}

/**
 * The speakers of a Transcribe again version, as its page names them: the labels with how much clean speech each has
 * (only a speaker with some can be remembered), the names given, and the open suggestions. Never a voice itself.
 */
export interface VersionSpeakersView {
  /** The recording it was transcribed from, and its transcript. */
  recording: string;
  transcript: string;
  transcript_sha256: string;
  labels: { label: string; seconds: number; can_remember: boolean }[];
  names: SpeakerName[];
  /** Lines moved to another speaker, as they still fit the transcript (see LineMove in speakerData.ts). */
  moves: LineMove[];
  suggestions: SpeakerSuggestion[];
  /** The speaker model the suggestions were made with: sent back with a Use, refused when it changed. */
  model_sha256: string | null;
  /** Its recording is still kept, so a voice can be remembered from it. */
  audio_kept: boolean;
}

/**
 * Where a meeting's files are on this computer now, for Open folder (`GET /api/meetings/:id/folder`). Paths are
 * relative to the workspace, with "/". The desktop app opens `path` itself, or, when `shared`, shows `first_file` in its
 * folder, so a digest's other meetings are not what the user sees first.
 */
export interface MeetingFolderView {
  /** `queued` in the meeting queue; `update` in an update not done yet; `reviewed` in its own folder; `kept` in a done update's materials (from before meeting folders). */
  stage: 'queued' | 'update' | 'reviewed' | 'kept';
  path: string;
  /** The folder is an update's materials/, which holds more than this meeting. */
  shared: boolean;
  /** The meeting's first file there, when `shared`; null otherwise. */
  first_file: string | null;
  /** A recording of it is in the folder. */
  has_audio: boolean;
  /** A transcript or notes of it is in the folder. */
  has_text: boolean;
  /** It came from a recording, so `has_audio: false` means the recording was not kept. */
  recorded: boolean;
}

async function versionSpeakers(ws: string, meeting: string, v: FolderVersion, audio: { name: string; sha256: string }[]): Promise<VersionSpeakersView | null> {
  if (!v.speakers) return null;
  // Moved lines count for their new label: a new speaker is listed, and the time of a moved line is no clean speech of
  // the label it left. They need the text; one that cannot be read now shows the speakers as detected.
  const stored = v.speakers.moves ?? [];
  const text = stored.length ? await readVersionFile(ws, meeting, v.id, v.speakers.transcript).catch(() => null) : null;
  const moves = text !== null ? liveMoves(writtenParts(text), stored) : [];
  const voices = text !== null ? voicesWithMoves(v.speakers.voices, text, moves) : v.speakers.voices;
  // With moves, only speakers some line counts for now, as the queue and the digest list them.
  const speaking = text !== null ? new Set(attributedLabels(text, moves)) : null;
  const listed = voices.filter((x) => !speaking || speaking.has(x.label));
  const added = [...new Set(moves.map((m) => m.to))].filter((l) => !voices.some((x) => x.label === l)).sort(labelOrder);
  const labels = [...listed.map((x) => x.label), ...added];
  return {
    recording: v.from?.name ?? '', transcript: v.speakers.transcript, transcript_sha256: v.speakers.transcript_sha256,
    labels: [...listed.map((x) => ({ label: x.label, seconds: x.seconds, can_remember: x.intervals.length > 0 })), ...added.map((label) => ({ label, seconds: 0, can_remember: false }))],
    // Names only of speakers listed; no suggestion that may rest on a moved line.
    names: (v.speakers.names ?? []).filter((n) => labels.includes(n.label)), moves,
    suggestions: openSuggestions(v.speakers, text).filter((x) => labels.includes(x.label)), model_sha256: v.speakers.suggestions?.model_sha256 ?? null,
    audio_kept: Boolean(v.from && audio.some((a) => a.name === v.from!.name && a.sha256 === v.from!.sha256)),
  };
}

/** The readable transcript of a recording, as a new version replaces it: its update's copy, or `<stem>.transcript.md`. */
function transcriptOf(update: ContextUpdate, recording: string): string {
  return update.transcripts.find((t) => t.source === recording)?.file ?? `${recording.replace(/\.[^.]+$/, '')}.transcript.md`;
}

function httpError(status: number, message: string): Error {
  return Object.assign(new Error(message), { statusCode: status });
}

const seedsOf = originalSeeds;

const labelOrder = (a: string, b: string) => Number(a.slice(8)) - Number(b.slice(8));

/** The originals of a meeting's reviewed version, as its page names them: stored ones, else from its update's record. */
export async function originalsView(ws: string, folder: Extract<FolderState, { state: 'ok' }>, u: ContextUpdate, m: HeldMeeting): Promise<OriginalSpeakersView[]> {
  const v1 = folder.manifest.versions.find((v) => v.made_from === 'review');
  if (!v1) return [];
  const current = folder.manifest.versions.find((v) => v.id === folder.manifest.current)!;
  const stored = v1.originals ?? [];
  const seeds = seedsOf(u, m);
  const seeded = seeds.filter((s) => !stored.some((o) => o.source.name === s.source.name)).map((s): OriginalSpeakers => ({
    source: s.source, from: s.audio ? folder.manifest.audio.find((a) => a.name === s.audio && a.sha256 === s.source.sha256) ?? null : null,
    transcript: s.transcript, transcript_sha256: s.transcript_sha256, voices: [], ...(s.names.length ? { names: s.names } : {}),
    ...(s.moves?.length ? { moves: s.moves } : {}),
  }));
  const out: OriginalSpeakersView[] = [];
  // Only people a suggestion may still name (recognition on, voice remembered, still a stakeholder); read once.
  const suggestible = stored.some((o) => o.suggestions?.items.length) ? await suggestibleRefs(ws) : new Set<string>();
  for (const o of [...stored, ...seeded]) {
    if (!v1.files.some((f) => f.name === o.transcript && f.sha256 === o.transcript_sha256)) continue;
    const text = await readVersionFile(ws, folder.manifest.id, v1.id, o.transcript).catch(() => null);
    if (text === null) continue;
    const moves = liveMoves(writtenParts(text), o.moves ?? []);
    // Only speakers some line counts for now, as the queue and the digest list them; a name of one whose lines all moved
    // away stays stored for Undo.
    const labels = attributedLabels(text, moves).sort(labelOrder);
    if (!labels.length) continue;
    const voices = voicesWithMoves(o.voices, text, moves);
    const audioKept = Boolean(o.from && folder.manifest.audio.some((a) => a.name === o.from!.name && a.sha256 === o.from!.sha256));
    // A suggestion made with another speaker model is stale: not shown (Use would be refused anyway).
    const fresh = o.suggestions?.model_sha256 === SPEAKER_MODEL.files[1]!.sha256;
    const suggestions = fresh ? openOriginalSuggestions(o).filter((i) => labels.includes(i.label) && suggestible.has(i.ref)) : [];
    out.push({
      // The page lists a recording by the audio name its digest gave it, kept here or not; without one, by its transcript.
      recording: o.source.name, file: seeds.find((x) => x.source.name === o.source.name)?.audio ?? o.from?.name ?? o.transcript, audio: o.from?.name ?? null, transcript: o.transcript, transcript_sha256: o.transcript_sha256,
      labels: labels.map((label) => {
        const voice = voices.find((v) => v.label === label);
        return { label, seconds: voice?.seconds ?? 0, can_remember: Boolean(voice?.intervals.length) };
      }),
      names: (o.names ?? []).filter((n) => labels.includes(n.label)), moves, audio_kept: audioKept, timings: o.voices.some((v) => v.intervals.length > 0),
      shown: current.files.some((f) => f.name === o.transcript && f.sha256 === o.transcript_sha256),
      suggestions, model_sha256: suggestions.length ? o.suggestions!.model_sha256 : null,
    });
  }
  return out;
}

/**
 * Text already read for a search, by file, size and time it was changed: typing a query searches every meeting again,
 * and most transcripts have not changed since the last key. Bounded, so it never holds more than a few hundred files.
 */
const searchCache = new Map<string, { stamp: string; text: string }>();
const SEARCH_CACHE_FILES = 300;

const contextUpdates = new ContextUpdateService();
const queue = new MeetingDigestService();
const workspace = new WorkspaceService();

/**
 * The chain of a meeting's record, when it has a final confirmed one: corrections can only build on that. Null for a
 * meeting without such a record, whose record is simply the one its update holds.
 */
function chainOf(u: ContextUpdate, m: HeldMeeting, all: ContextUpdate[]): CorrectionChain | null {
  // No record linked to it any more, yet corrections claim it: their chain, broken, so they are never hidden.
  if (!m.record) {
    const claim = all.find((c) => c.kind === CORRECTION_KIND && c.correction?.meeting === m.id);
    return claim?.correction ? correctionChain(m.id, claim.correction.root, all) : null;
  }
  // Also for an original that is not final or not confirmed (any more): corrections that build on it show it broken.
  return correctionChain(m.id, { update_id: u.id, record_id: m.record.id }, all);
}

/**
 * A meeting known only from its corrections: its original update is gone. Listed as broken, with no record of its
 * own, linking to its latest correction, so the corrections are never lost from sight.
 */
function orphan(meeting: string, corrections: ContextUpdate[]): HistoryMeeting {
  const latest = corrections[0]!;
  const r = latest.meeting_records[0];
  return {
    id: meeting, linkable: false, review_state: 'final', record_state: 'none', update_id: latest.id, origin: 'update',
    title: r?.title || meeting, meeting_date: r?.meeting_date ?? '', people: [], attendee_refs: [], record_date: '', recorded: false,
    update: { id: latest.id, title: latest.title, status: latest.status, created_at: latest.created_at, analyzed_at: latest.analyzed_at, applied_at: latest.applied_at, context_changed: false },
    record: null, record_owner: null, unlinked_records: 0, kept: false, update_keeps_files: false, deleted: null,
    correction: { state: 'broken', head_at: null, original: latest.correction!.root, open: corrections.filter((u) => u.status !== 'done').map((u) => u.id) },
    retention_start: r?.meeting_date || latest.created_at.slice(0, 10), has_text: false, has_files: false,
  };
}

/**
 * `present`: the meeting's files that are on disk now, as meetingFiles finds them (its folder's current version and
 * recordings, else its update's materials), for the list and the detail alike.
 */
function summary(u: ContextUpdate, m: HeldMeeting, present: Set<string>, chain: CorrectionChain | null = null): HistoryMeeting {
  const deleted = u.deleted_meetings.some((d) => d.meeting === m.key);
  return {
    ...rowOf(u, m, chain),
    has_text: !deleted && m.files.some((f) => present.has(f) && isMeetingText(f)),
    has_files: !deleted && m.files.some((f) => present.has(f)),
  };
}

function rowOf(u: ContextUpdate, m: HeldMeeting, chain: CorrectionChain | null = null): HistoryRow {
  const deleted = u.deleted_meetings.find((d) => d.meeting === m.key);
  const linked = new Set(heldMeetings(u).map((h) => h.record?.id).filter(Boolean));
  const unlinked = m.origin === 'digest' ? u.meeting_records.filter((r) => !linked.has(r.id)).length : 0;
  // The record shown is the current version: a correction's, once one counts. The files stay the original update's.
  const current = chain?.head && chain.head.update_id !== u.id ? chain.head_record : null;
  const record = current ?? m.record;
  return {
    id: m.id,
    linkable: m.linkable,
    review_state: reviewState(u),
    record_state: m.record ? 'linked' : unlinked ? 'ambiguous' : 'none',
    update_id: u.id,
    origin: m.origin,
    // A correction's values whenever one counts, also an emptied date: never the original's behind it.
    title: current ? current.title : m.title,
    meeting_date: current ? current.meeting_date : m.meeting_date,
    people: (record?.attendees ?? []).map((p) => p.name).filter(Boolean),
    attendee_refs: [...new Set((record?.attendees ?? []).map((p) => p.ref).filter((r): r is string => typeof r === 'string' && /^(STK|GRP)-\d{4}$/.test(r)))],
    record_date: record?.meeting_date ?? '',
    recorded: m.recorded,
    update: {
      id: u.id, title: u.title, status: u.status, created_at: u.created_at, analyzed_at: u.analyzed_at, applied_at: u.applied_at,
      // Something reviewed in it was changed in the context. A digest changes the context as one update, not per meeting.
      context_changed: u.proposals.some((p) => p.decision === 'accepted' && (p.outcome === 'applied' || p.outcome === 'merged' || (p.action === 'remove' && Boolean(p.outcome) && p.outcome !== 'skipped'))),
      // Its update keeps its own copy of the original files: deleting the meeting does not delete those.
      ...(u.keep_materials ? { keeps_files: true } : {}),
    },
    record: record ? { id: record.id, revision: record.revision, confirmation: record.confirmation, confirmed_at: record.confirmed_at, link: m.link } : null,
    record_owner: record ? { update_id: current ? chain!.head!.update_id : u.id, record_id: record.id } : null,
    correction: chain && chain.state !== 'original'
      ? { state: chain.state, head_at: chain.head?.at ?? null, original: chain.root, open: chain.open, head_changed: chain.head_changed }
      : chain?.open.length ? { state: 'original', head_at: null, original: chain.root, open: chain.open } : null,
    unlinked_records: unlinked,
    kept: u.kept_meetings.includes(m.key),
    update_keeps_files: u.keep_materials,
    deleted: deleted ? { at: deleted.at, by: deleted.by, in_trash: Boolean(deleted.trash) } : null,
    retention_start: retentionStart(m, u),
  };
}

/** `fn` over `items`, at most `limit` at a time, results in the order of `items`. */
async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array<R>(items.length);
  let next = 0;
  const worker = async () => { while (next < items.length) { const i = next++; out[i] = await fn(items[i]!); } };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

/** How many meetings' files the list checks at once. */
const LIST_FILE_CHECKS = 8;

/** What a file left by an upgrade is itself (not the row it is shown on): a readable copy is a transcript. */
type UpgradeFileKind = 'transcript' | 'notes' | 'recording';
function upgradeFileKind(u: ContextUpdate, file: string): UpgradeFileKind {
  if (AUDIO_EXTENSIONS.has(path.extname(file).toLowerCase())) return 'recording';
  if (path.extname(file).toLowerCase() === '.vtt' || u.transcripts.some((t) => t.file === file || t.source === file)) return 'transcript';
  return 'notes';
}

/**
 * Where the upgrade of a meeting kept before meeting folders stands (see MeetingDetail.upgrade). Opening a meeting that
 * waits only asks the background job to do it next: the page never waits for a copy.
 */
function upgradeView(u: ContextUpdate, m: HeldMeeting, folder: Extract<FolderState, { state: 'ok' }> | null, deleted: boolean, rowOf: (file: string) => string): MeetingDetail['upgrade'] {
  if (!keptBeforeFolders(u)) return null;
  const receipt = folder?.manifest.migration;
  const recorded = u.meeting_upgrades.find((x) => x.meeting === m.key);
  if (receipt || recorded) {
    // A recording waiting for room that the update no longer keeps will never come: not promised.
    const skipped = (recorded?.skipped ?? receipt?.skipped ?? []).filter((x) => x.reason !== 'no_room' || keepsAudio(u)).map((x) => ({ file: rowOf(x.name), kind: upgradeFileKind(u, x.name), reason: x.reason }))
      .filter((x, i, all) => all.findIndex((y) => y.file === x.file && y.kind === x.kind && y.reason === x.reason) === i);
    const problem = recorded?.result === 'blocked' || recorded?.result === 'failed' ? recorded.result : null;
    return { state: 'done', problem, skipped };
  }
  if (folder || deleted) return null;
  nudgeLegacyUpgrade(m.id);
  return { state: 'pending' };
}

export class MeetingHistoryService {
  /**
   * Every meeting held by a context update, newest first. Updates that cannot be read are left out, as in Context.
   * Which files are there is read from disk, one listing per folder, a few meetings at a time; reading never finishes an
   * update's cleanup, and a meeting whose files cannot be checked (its folder moving meanwhile) counts as having none.
   * `files: false` skips the disk for callers that need only who, what and when (no `has_text`, `has_files`).
   */
  async list(): Promise<HistoryMeeting[]>;
  async list(options: { files: false }): Promise<HistoryRow[]>;
  async list(options: { files?: boolean } = {}): Promise<HistoryRow[]> {
    const all = await contextUpdates.list();
    const ws = workspace.getWorkspacePath();
    const pairs = all.flatMap((u) => heldMeetings(u).map((m) => ({ u, m })));
    const out: HistoryRow[] = options.files === false
      ? pairs.map(({ u, m }) => rowOf(u, m, chainOf(u, m, all)))
      : await (async () => {
        const materials = new Map<string, Promise<Set<string>>>();
        const listing = (id: string) => {
          if (!materials.has(id)) materials.set(id, plainFilesIn(path.join(ws, 'context-updates', id, 'materials')));
          return materials.get(id)!;
        };
        return mapLimit(pairs, LIST_FILE_CHECKS, async ({ u, m }) => {
          const present = await listing(u.id).then((names) => meetingFiles(ws, u, m, names)).then((f) => f.present, () => new Set<string>());
          return summary(u, m, present, chainOf(u, m, all));
        });
      })();
    // Corrections whose meeting is no longer held by any update: shown, broken, rather than lost.
    const orphans = new Map<string, ContextUpdate[]>();
    for (const u of all) {
      if (u.kind !== CORRECTION_KIND || !u.correction || out.some((m) => m.id === u.correction!.meeting)) continue;
      orphans.set(u.correction.meeting, [...(orphans.get(u.correction.meeting) ?? []), u]);
    }
    for (const [meeting, corrections] of orphans) out.push(orphan(meeting, corrections));
    return out.sort((a, b) => b.meeting_date.localeCompare(a.meeting_date) || b.update_id.localeCompare(a.update_id) || a.id.localeCompare(b.id));
  }

  /** The update holding a meeting, and the meeting in it. A queued id belongs to the newest digest that names it. */
  private async held(id: string): Promise<{ update: ContextUpdate; meeting: HeldMeeting }> {
    if (!isMeetingId(id)) throw httpError(400, 'Invalid meeting id');
    const imported = importedParts(id);
    const updates = imported ? [await contextUpdates.list().then((all) => all.find((u) => u.id === imported.update))] : await contextUpdates.list();
    for (const u of updates) {
      const meeting = u ? heldMeetings(u).find((m) => m.id === id) : undefined;
      // A record id can still change while its update is reviewed: no feature may hold on to it until it is done.
      if (u && meeting && !meeting.linkable) throw httpError(409, `This meeting waits for the review of ${u.id}: open it in Context > Updates`);
      if (u && meeting) return { update: u, meeting };
    }
    throw httpError(404, `Meeting not found: ${id}`);
  }

  async detail(id: string): Promise<MeetingDetail> {
    const { update: listed } = await this.held(id);
    // The detail read finishes a done update's cleanup, as opening it in Context does, and says which tasks still exist.
    const update = await contextUpdates.get(listed.id);
    const meeting = heldMeetings(update).find((m) => m.id === id);
    if (!meeting) throw httpError(404, `Meeting not found: ${id}`);
    if (!meeting.linkable) throw httpError(409, `This meeting waits for the review of ${update.id}: open it in Context > Updates`);
    // Each file where it is now: the meeting's own folder once its text moved there, else the update's materials.
    const where = await meetingFiles(workspace.getWorkspacePath(), update, meeting);
    const folder = where.folder;
    const deleted = update.deleted_meetings.find((d) => d.meeting === meeting.key);
    // A deleted meeting has no files to open, as file() says, even when its update still keeps its originals.
    const present = deleted ? new Set<string>() : where.present;
    const copies = new Map(update.transcripts.map((t) => [t.file, t]));
    const prefix = meeting.origin === 'digest' ? `${meeting.id}-` : '';
    // Only the files its deletion moved: an audio file or photo was removed when the update was done, not with the meeting.
    const movedWith = (names: string[]) => Boolean(deleted && names.some((n) => deleted.files.includes(n)));
    // Recordings kept for a while to remember voices: from the folder once it has them, else from the digest's record.
    const voiceRecordings: MeetingDetail['voice_recordings'] = [];
    const temporary = temporaryFiles(update);
    const over = temporary.size ? lapsedFiles(update, await readRetention(workspace.getWorkspacePath())) : new Map<string, { why: 'expired' | 'revoked'; at: string }>();
    for (const [file, t] of temporary) {
      if (!meeting.files.includes(file)) continue;
      const inFolder = folder?.manifest.audio.find((a) => a.name === file && a.until);
      const removed = folder?.manifest.audio_removed?.find((r) => r.name === file);
      const gone = removed ? { at: removed.at, why: removed.why } : inFolder ? null : over.get(file) ?? null;
      voiceRecordings.push({ file, name: file, until: gone ? null : inFolder?.until ?? t?.until ?? null, removed_at: gone?.at ?? null, why: gone?.why ?? null });
    }
    // One that would have been kept, but there was no room: when the digest was made, or when its folder was written.
    for (const r of (meeting.origin === 'digest' ? update.digest_meetings.find((m) => m.id === meeting.id)?.recordings : undefined) ?? []) {
      if (r.audio_not_kept === 'no_room') voiceRecordings.push({ file: r.source, name: r.source, until: null, removed_at: null, why: 'no_room' });
    }
    for (const v of voiceRecordings) if (v.why === 'no_room') v.removed_at = null;
    for (const v of voiceRecordings) if (v.name.startsWith(prefix)) v.name = v.name.slice(prefix.length);
    const removedForVoices = new Map(voiceRecordings.filter((v) => v.removed_at).map((v) => [v.file, v.removed_at!]));
    const why = (names: string[]): MissingReason => {
      if (deleted && movedWith(names)) return { code: deleted.trash ? 'in_trash' : 'deleted' };
      const removed = names.map((n) => removedForVoices.get(n)).find(Boolean);
      if (removed) return { code: 'removed_for_voices', at: removed };
      if (update.status !== 'done') return { code: 'not_in_update' };
      return { code: 'removed_when_done', update_id: update.id, at: update.applied_at ?? null, before_kept: Boolean(update.applied_at) && !update.keep_meeting_text };
    };
    const sources: MeetingSource[] = meeting.files
      // A readable copy is how its original is read, not a file of its own; one whose original is gone stands alone.
      .filter((f) => !copies.has(f) || !meeting.files.includes(copies.get(f)!.source))
      .map((file) => {
        const ext = path.extname(file).toLowerCase();
        const copy = update.transcripts.find((t) => t.source === file);
        const kind = AUDIO_EXTENSIONS.has(ext) ? 'recording' as const
          : copy || ext === '.vtt' || copies.has(file) ? 'transcript' as const
            : isMeetingText(file) ? 'notes' as const : 'file' as const;
        const isPresent = present.has(file) || Boolean(copy && present.has(copy.file));
        const names = copy ? [file, copy.file] : [file];
        return {
          file, name: file.startsWith(prefix) ? file.slice(prefix.length) : file, kind, present: isPresent,
          state: isPresent ? 'present' as const : deleted?.trash && movedWith(names) ? 'unavailable' as const : 'missing' as const,
          sha256: recordedHash(update, file),
          // A kept recording is read through its transcript, like any original with a readable copy.
          readable: kind === 'transcript' || kind === 'notes' || (kind === 'recording' && Boolean(copy)),
          playable: kind === 'recording' && !deleted && present.has(file),
          retranscribable: kind === 'recording' && !deleted && present.has(file) && Boolean(folder?.manifest.audio.some((a) => a.name === file)),
          speakers_again: false,
          speakers_again_blocked: null,
          ...(isPresent ? { missing: null, missing_reason: null } : (() => { const r = why(names); return { missing: missingText(r), missing_reason: r }; })()),
        };
      });
    // A recording whose audio left the queue without going into the digest (Keep recordings off).
    const digest = meeting.origin === 'digest' ? update.digest_meetings.find((m) => m.id === meeting.id) : undefined;
    for (const r of digest?.recordings ?? []) {
      if (r.file === null) {
        const reason: MissingReason = { code: r.audio_not_kept === 'no_room' ? 'not_kept_no_room' : 'not_kept_recording' };
        sources.push({
          file: r.source, name: r.source, kind: 'recording', present: false, state: 'missing', sha256: r.source_sha256 || null, readable: false, playable: false, retranscribable: false,
          speakers_again: false, speakers_again_blocked: null,
          missing: missingText(reason), missing_reason: reason,
          ...(r.audio_not_kept === 'no_room' ? { missing_code: 'no_room' as const } : {}),
        });
      }
    }
    // Find speakers again only where the transcript shown now was made from that very recording; offered but not yet
    // possible without the speaker model, and never for a recording longer than speaker detection takes.
    let speakerModel: boolean | null = null;
    for (const s of sources) {
      const audio = s.retranscribable && folder ? folder.manifest.audio.find((a) => a.name === s.file) : undefined;
      if (!audio) continue;
      const check = await speakersAgainCheck(folder!, audio, transcriptOf(update, s.file), true).catch(() => null);
      if (!check || (check.problem && !check.too_long)) continue;
      speakerModel ??= Boolean(await new TranscriptionModelService().installedPath(SPEAKER_MODEL.id).catch(() => null));
      s.speakers_again = true;
      s.speakers_again_blocked = check.too_long ? 'too_long' : speakerModel ? null : 'speaker_model';
    }
    const order = { transcript: 0, notes: 1, recording: 2, file: 3 };
    sources.sort((a, b) => order[a.kind] - order[b.kind] || a.name.localeCompare(b.name));
    const original = meeting.record ? update.meeting_records.find((r) => r.id === meeting.record!.id) ?? null : null;
    const chain = chainOf(update, meeting, await contextUpdates.list());
    // The current version of the record: a correction's once one counts, else the original.
    const corrected = chain?.head && chain.head.update_id !== update.id && chain.head_record ? structuredClone(chain.head_record) : null;
    // A correction's record says which people and tasks still exist, as the original does (read through its update).
    if (corrected) await contextUpdates.markLinkedPeople([corrected]);
    const record = chain?.head && chain.head.update_id !== update.id ? corrected : original;
    const linked = new Set(heldMeetings(update).map((h) => h.record?.id).filter(Boolean));
    return {
      meeting: summary(update, meeting, present, chain),
      record,
      update_records: record ? [] : update.meeting_records.filter((r) => !linked.has(r.id)).map((r) => ({ id: r.id, title: r.title, meeting_date: r.meeting_date, confirmation: r.confirmation })),
      sources,
      versions: folder ? await Promise.all(folder.manifest.versions.map(async (v) => ({ id: v.id, at: v.at, made_from: v.made_from, model: v.model ?? null, correction: v.correction ?? null, current: v.id === folder.manifest.current, speakers: await versionSpeakers(workspace.getWorkspacePath(), folder.manifest.id, v, folder.manifest.audio), only_speakers: v.only_speakers === true }))) : [],
      transcription: folder?.manifest.transcribe
        ? {
          file: folder.manifest.transcribe.file, model: folder.manifest.transcribe.model, status: folder.manifest.transcribe.status, error: folder.manifest.transcribe.error ?? null,
          started_at: folder.manifest.transcribe.started_at ?? null, only_speakers: folder.manifest.transcribe.only === 'speakers', request: requestIdentity(folder.manifest.transcribe),
          reason: folder.manifest.transcribe.reason ?? null,
        }
        : null,
      // Only while its text is here: a meeting in the trash names nothing.
      // While its update waits for review, from the update's materials and speakers file (reviewSpeakers.ts).
      originals: deleted ? [] : folder ? await originalsView(workspace.getWorkspacePath(), folder, update, meeting)
        : update.status !== 'done' ? await reviewOriginals(workspace.getWorkspacePath(), update, meeting.id, { digestMoving: await contextUpdates.digestMovingIn(update.id) }) : [],
      voice_recordings: deleted ? [] : voiceRecordings,
      voice_recordings_removable: Boolean(folder && !deleted && voiceRecordings.some((v) => v.until)),
      // A readable copy left out is shown on its original's row, as the Files tab lists it.
      upgrade: upgradeView(update, meeting, folder, Boolean(deleted), (file) => (sources.some((s) => s.file === file) ? file : copies.get(file)?.source ?? file)),
    };
  }

  /**
   * Remove now: removes the recordings of a reviewed meeting that are kept for a while to remember voices, before their
   * time is up. Its names, text and remembered voices stay; a recording kept for good or with the update's files stays.
   */
  async removeVoiceRecordings(id: string): Promise<void> {
    const { update, meeting } = await this.held(id);
    if (update.deleted_meetings.some((d) => d.meeting === meeting.key)) throw httpError(410, 'This meeting was deleted');
    const where = await meetingFiles(workspace.getWorkspacePath(), update, meeting);
    if (!where.folder || !where.folder.manifest.audio.some((a) => a.until)) throw httpError(409, 'This meeting has no recording kept to remember voices');
    await settleFolder(workspace.getWorkspacePath(), id, true);
    // And any copy of them still left in its update's materials (an install cut short, say).
    await contextUpdates.retireTemporaryMaterials(update.id);
  }

  /**
   * Names speakers of one recording's original transcript in the reviewed version (`recording`, as queued), apart from
   * the confirmed record. A v1 kept before its originals were starts from the names its update recorded, once.
   */
  async nameOriginalSpeakers(id: string, version: string, body: Record<string, unknown>, names: unknown,
    suggestion?: { label: string; ref: string; model_sha256: string }): Promise<Awaited<ReturnType<typeof nameOriginalSpeakers>>> {
    const { update, meeting } = await this.held(id);
    if (update.deleted_meetings.some((d) => d.meeting === meeting.key)) throw httpError(410, 'This meeting was deleted');
    const seeds = seedsOf(update, meeting);
    return nameOriginalSpeakers(workspace.getWorkspacePath(), id, { version, recording: body['recording'], transcript_sha256: body['transcript_sha256'], update: update.id }, names,
      (recording) => seeds.find((s) => s.source.name === recording) ?? null, suggestion);
  }

  /** "Not them" on a suggestion of one recording's original transcript in the reviewed version. Nothing is learned. */
  async dismissOriginalSuggestion(id: string, version: string, body: Record<string, unknown>, label: unknown, shown: { ref: unknown; model_sha256: unknown }): Promise<void> {
    const { update, meeting } = await this.held(id);
    if (update.deleted_meetings.some((d) => d.meeting === meeting.key)) throw httpError(410, 'This meeting was deleted');
    await dismissOriginalSuggestion(workspace.getWorkspacePath(), id, { version, recording: body['recording'], transcript_sha256: body['transcript_sha256'], update: update.id }, label, shown);
  }

  /**
   * Names speakers of one recording of a meeting whose update waits for review (reviewSpeakers.ts). `update`: the update
   * the page found the meeting in; another one holding it now is refused as stale.
   */
  async nameReviewSpeakers(id: string, body: Record<string, unknown>, names: unknown): Promise<Awaited<ReturnType<ContextUpdateService['nameReviewSpeakers']>>> {
    const { update } = await this.held(id);
    // Required: a click is bound to the update the page found the meeting in, never to whichever holds it now.
    if (typeof body['update'] !== 'string') throw httpError(400, 'Invalid update: the update the meeting\'s page showed');
    if (body['update'] !== update.id) throw httpError(409, 'This meeting belongs to another update now; open it again');
    return contextUpdates.nameReviewSpeakers(update.id, id, { recording: body['recording'], transcript_sha256: body['transcript_sha256'] }, names);
  }

  /**
   * Moves one line of a recording's original transcript in the reviewed version to another speaker, or back, apart
   * from the confirmed record, like naming: refused for a deleted meeting and for a folder of another review.
   */
  async moveOriginalLine(id: string, version: string, body: Record<string, unknown>): Promise<Awaited<ReturnType<typeof moveOriginalLine>>> {
    const { update, meeting } = await this.held(id);
    if (update.deleted_meetings.some((d) => d.meeting === meeting.key)) throw httpError(410, 'This meeting was deleted');
    const seeds = seedsOf(update, meeting);
    return moveOriginalLine(workspace.getWorkspacePath(), id, { version, recording: body['recording'], transcript_sha256: body['transcript_sha256'], update: update.id }, body,
      (recording) => seeds.find((s) => s.source.name === recording) ?? null);
  }

  /**
   * Where a meeting's files are now, for Open folder: its queue folder, its own folder under meetings/, or its update's
   * materials/. Read only. Every folder is checked to lie inside the workspace with no link on the way; a meeting in the
   * trash or without files on disk answers 404.
   */
  async folder(id: string): Promise<MeetingFolderView> {
    if (!isMeetingId(id)) throw httpError(400, 'Invalid meeting id');
    const ws = workspace.getWorkspacePath();
    const rel = (full: string) => path.relative(ws, full).split(path.sep).join('/');
    const isFile = (full: string) => fsp.lstat(full).then((st) => st.isFile(), () => false);
    const unsafe = () => httpError(409, 'This meeting\'s folder cannot be opened: it is a link or lies outside the workspace.');
    const facts = (names: string[]) => ({
      has_audio: names.some((n) => AUDIO_EXTENSIONS.has(path.extname(n).toLowerCase())),
      has_text: names.some((n) => isMeetingText(n)),
    });
    if (QUEUED_MEETING_ID.test(id)) {
      const inQueue = await queue.loadMeeting(id).catch(() => null);
      if (inQueue) {
        const dir = await queue.meetingFolder(id).catch(() => { throw unsafe(); });
        const names = [...new Set(inQueue.files.flatMap((f) => [f.name, f.recording?.transcript, f.recording?.draft?.transcript].filter((n): n is string => Boolean(n))))];
        const present: string[] = [];
        for (const name of names) if (path.basename(name) === name && await isFile(path.join(dir, name))) present.push(name);
        return { stage: 'queued', path: rel(dir), shared: false, first_file: null, ...facts(present), recorded: inQueue.files.some((f) => f.recording) };
      }
    }
    const { update: listed } = await this.held(id);
    // Read as the detail does, so the update's materials on disk are known.
    const update = await contextUpdates.get(listed.id);
    const meeting = heldMeetings(update).find((m) => m.id === id);
    if (!meeting) throw httpError(404, `Meeting not found: ${id}`);
    const deleted = update.deleted_meetings.find((d) => d.meeting === meeting.key);
    if (deleted?.trash) throw httpError(404, 'This meeting is in the trash: restore it first to open its folder.');
    if (deleted) throw httpError(404, 'This meeting\'s transcript and notes were deleted for good.');
    const where = await meetingFiles(ws, update, meeting);
    const present = meeting.files.filter((f) => where.present.has(f));
    if (!present.length) throw httpError(404, 'This meeting\'s files are no longer kept on this computer.');
    if (where.folder) {
      const dir = await workspaceEntry(ws, where.folder.dir).catch(() => { throw unsafe(); });
      return { stage: 'reviewed', path: rel(dir), shared: false, first_file: null, ...facts(present), recorded: meeting.recorded };
    }
    const materials = await workspaceEntry(ws, path.join(ws, 'context-updates', update.id, 'materials')).catch(() => { throw unsafe(); });
    const first = present[0]!;
    // fileInside resolves links: the file must really be in materials/, and materials/ itself is no link (above).
    if (!(await where.path(first))) throw httpError(404, 'This meeting\'s files are no longer kept on this computer.');
    const shared = (update.material_files ?? []).some((f) => !meeting.files.includes(f.name));
    return {
      stage: update.status === 'done' ? 'kept' : 'update', path: rel(materials), shared,
      first_file: shared ? rel(path.join(materials, first)) : null, ...facts(present), recorded: meeting.recorded,
    };
  }

  // ---- versions and Transcribe again ------------------------------------------------------------------------------

  /**
   * Asks for a kept recording of a reviewed meeting to be transcribed again with `model` (a downloaded one), in the
   * language and with the speaker setting of Settings > Transcription. The result becomes a new version; the current
   * one stays until the user chooses.
   */
  async transcribeAgain(id: string, input: unknown): Promise<void> {
    const body = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
    const asked = topLevelName(body['file'] as string);
    if (body['only'] !== undefined) return this.findSpeakersAgain(id, asked, body['only'], body['version']);
    const model = body['model'];
    if (typeof model !== 'string' || !CATALOG.some((m) => m.id === model)) throw httpError(400, 'Invalid model: use one of Settings > Transcription');
    const models = new TranscriptionModelService();
    const use = await runnableModel(model);
    if (use !== model) throw httpError(409, 'That GPU model is not verified here: run its speed test first');
    if (!await models.installedPath(use)) throw httpError(409, 'That model is not downloaded: download it in Settings > Transcription first');
    const { update, meeting } = await this.held(id);
    if (update.deleted_meetings.some((d) => d.meeting === meeting.key)) throw httpError(410, 'This meeting was deleted');
    if (!meeting.files.includes(asked) || !AUDIO_EXTENSIONS.has(path.extname(asked).toLowerCase())) throw httpError(404, 'No such recording in this meeting');
    const settings = await models.readSettings();
    // The new transcript takes the place of this recording's readable copy, under the same name.
    const transcript = transcriptOf(update, asked);
    await requestTranscription(workspace.getWorkspacePath(), id, { file: asked, transcript, model: use, language: settings.language, speakers: settings.speakers === true });
  }

  /**
   * Find speakers again (#481): only the speakers of a kept recording are found again, and put on the lines of the
   * transcript shown now; the words stay. Needs the speaker model, and a transcript made from this very recording.
   */
  private async findSpeakersAgain(id: string, asked: string, only: unknown, version: unknown): Promise<void> {
    if (only !== 'speakers') throw httpError(400, 'Invalid only: use speakers');
    // The version the page showed: its words are the ones the user agreed to keep.
    if (version !== undefined && (typeof version !== 'string' || !/^v\d{1,4}$/.test(version))) throw httpError(400, 'Invalid version: the one the page shows, like v2');
    // The meeting and its recording first, so a deleted or unknown one says so whatever is downloaded.
    const { update, meeting } = await this.held(id);
    if (update.deleted_meetings.some((d) => d.meeting === meeting.key)) throw httpError(410, 'This meeting was deleted');
    if (!meeting.files.includes(asked) || !AUDIO_EXTENSIONS.has(path.extname(asked).toLowerCase())) throw httpError(404, 'No such recording in this meeting');
    const models = new TranscriptionModelService();
    if (!await models.installedPath(SPEAKER_MODEL.id).catch(() => null)) {
      throw httpError(409, 'The speaker model is not downloaded: download it in Settings > Transcription first');
    }
    // The request names a real transcription model and language: this dashboard runs only speaker detection, while an
    // older one, which knows no `only`, transcribes again in full with them instead of failing.
    const settings = await models.readSettings();
    await requestTranscription(workspace.getWorkspacePath(), id, {
      file: asked, transcript: transcriptOf(update, asked), model: await runnableModel(settings.model), language: settings.language, speakers: true, only: 'speakers',
    }, version as string | undefined);
  }

  async chooseVersion(id: string, version: unknown): Promise<void> {
    const { update, meeting } = await this.held(id);
    if (update.deleted_meetings.some((d) => d.meeting === meeting.key)) throw httpError(410, 'This meeting was deleted');
    await chooseVersion(workspace.getWorkspacePath(), id, version);
  }

  /**
   * A file of a meeting as text to read: a transcript as its readable copy, notes as they are. Only a file of this
   * meeting, and only text: never a way to read any file of the workspace.
   */
  async text(id: string, name: unknown): Promise<string> {
    return (await this.textWithDigest(id, name)).text;
  }

  /**
   * The same text, with the SHA-256 of the file's bytes it was made from: what a transcript's `transcript_sha256` is,
   * so the page can tell the text it shows is that very transcript even when decoding changed its bytes (a BOM, UTF-16).
   */
  async textWithDigest(id: string, name: unknown): Promise<{ text: string; sha256: string }> {
    const asked = topLevelName(name as string);
    // From here on, the name as the meeting stores it, never the one from the request: a converted transcript holds
    // its file's name, and a response should not echo what the request sent.
    if (QUEUED_MEETING_ID.test(id)) {
      const inQueue = await queue.loadMeeting(id).catch(() => null);
      if (inQueue) {
        const stored = inQueue.files.find((f) => f.name === asked)?.name;
        if (!stored) throw httpError(404, 'No such file in this meeting');
        return this.readAsText(await fileInside(await queue.meetingFolder(id), stored), stored);
      }
    }
    const { update, meeting } = await this.held(id);
    const file = meeting.files.find((f) => f === asked);
    if (!file) throw httpError(404, 'No such file in this meeting');
    if (update.deleted_meetings.some((d) => d.meeting === meeting.key)) throw httpError(410, 'This meeting was deleted');
    const copy = update.transcripts.find((t) => t.source === file);
    const where = await meetingFiles(workspace.getWorkspacePath(), update, meeting);
    const shown = copy ? await where.path(copy.file) : null;
    if (shown) return this.readAsText(shown, copy!.file);
    const original = await where.path(file);
    if (!original) throw httpError(410, 'This file is no longer kept');
    return this.readAsText(original, file);
  }

  /**
   * A recording of a meeting, to play: only an audio file of this meeting, never any other file of the workspace. A
   * queued meeting's recording is refused while it is still being recorded.
   */
  async audio(id: string, name: unknown): Promise<string> {
    const asked = topLevelName(name as string);
    if (!AUDIO_EXTENSIONS.has(path.extname(asked).toLowerCase())) throw httpError(415, 'Only a recording can be played here; open the file instead');
    if (QUEUED_MEETING_ID.test(id)) {
      const inQueue = await queue.loadMeeting(id).catch(() => null);
      if (inQueue) {
        const stored = inQueue.files.find((f) => f.name === asked)?.name;
        if (!stored) throw httpError(404, 'No such recording in this meeting');
        if (inQueue.live?.name === stored) throw httpError(409, 'This recording is still being made');
        return fileInside(await queue.meetingFolder(id), stored);
      }
    }
    const { update, meeting } = await this.held(id);
    const file = meeting.files.find((f) => f === asked);
    if (!file) throw httpError(404, 'No such recording in this meeting');
    if (update.deleted_meetings.some((d) => d.meeting === meeting.key)) throw httpError(410, 'This meeting was deleted');
    const full = await (await meetingFiles(workspace.getWorkspacePath(), update, meeting)).path(file);
    if (!full) throw httpError(410, 'This recording is no longer kept');
    return full;
  }

  /**
   * A file of a meeting an update holds, to open as it is (an original transcript, notes, a photo): only a file of
   * this meeting, wherever it is kept now, and never one of a deleted meeting.
   */
  async file(id: string, name: unknown): Promise<string> {
    const asked = topLevelName(name as string);
    const { update, meeting } = await this.held(id);
    const file = meeting.files.find((f) => f === asked);
    if (!file) throw httpError(404, 'No such file in this meeting');
    if (update.deleted_meetings.some((d) => d.meeting === meeting.key)) throw httpError(410, 'This meeting was deleted');
    const full = await (await meetingFiles(workspace.getWorkspacePath(), update, meeting)).path(file);
    if (!full) throw httpError(410, 'This file is no longer kept');
    return full;
  }

  /**
   * Meetings whose own transcripts and notes hold every word of `query`, with where. Only text the reader can show:
   * queued meetings and meetings an update holds, never one in the trash, never audio or other files.
   */
  async search(query: unknown): Promise<{ results: SearchHit[]; searched: number }> {
    if (typeof query !== 'string' || query.trim().length < MIN_QUERY || query.length > MAX_QUERY) {
      throw httpError(400, `Search for ${MIN_QUERY} to ${MAX_QUERY} characters`);
    }
    const words = queryWords(query);
    const results: SearchHit[] = [];
    let searched = 0;
    const seen = new Set<string>();
    const { meetings: queued } = await queue.readQueue();
    for (const m of queued) {
      // Each recording's transcript (or its live draft), and transcripts or notes added as files: what its reader shows.
      const shown = new Set(m.files.flatMap((f) => [f.recording?.transcript, f.recording?.draft?.transcript].filter((n): n is string => Boolean(n))));
      const names = [...shown, ...m.files.filter((f) => !f.recording && !shown.has(f.name) && isMeetingText(f.name)).map((f) => f.name)];
      const folder = await queue.meetingFolder(m.id).catch(() => null);
      const texts = folder ? await this.searchTexts(names.map((name) => ({ file: name, read: () => fileInside(folder, name) }))) : [];
      seen.add(m.id);
      if (!texts.length) continue;
      searched++;
      const hit = searchMeeting(m.id, texts, words);
      if (hit) results.push(hit);
    }
    for (const u of await contextUpdates.list()) {
      for (const m of heldMeetings(u)) {
        // A meeting being handed to a digest is listed by the queue; one in the trash is not searched.
        if (seen.has(m.id) || u.deleted_meetings.some((d) => d.meeting === m.key)) continue;
        seen.add(m.id);
        const copies = new Map(u.transcripts.map((t) => [t.source, t.file]));
        // An original with a readable copy is read as that copy, named by the original, as the reader does.
        const files = m.files.filter((f) => !u.transcripts.some((t) => t.file === f && m.files.includes(t.source)));
        const where = await meetingFiles(workspace.getWorkspacePath(), u, m);
        const texts = await this.searchTexts(files.flatMap((f) => {
          const read = copies.get(f) ?? f;
          return isMeetingText(read) ? [{ file: f, read: async () => (await where.path(read)) ?? Promise.reject(new Error('gone')) }] : [];
        }));
        if (!texts.length) continue;
        searched++;
        const hit = searchMeeting(m.id, texts, words);
        if (hit) results.push(hit);
      }
    }
    return { results, searched };
  }

  /** The text of each file that can still be read; one that is gone, too large or not text is left out. */
  private async searchTexts(files: { file: string; read: () => Promise<string> }[]): Promise<{ file: string; text: string }[]> {
    const out: { file: string; text: string }[] = [];
    for (const { file, read } of files) {
      const full = await read().catch(() => null);
      const stat = full ? await fsp.stat(full).catch(() => null) : null;
      if (!full || !stat || stat.size > MAX_CONVERT_BYTES) continue;
      const stamp = `${stat.size}:${stat.mtimeMs}`;
      let text = searchCache.get(full)?.stamp === stamp ? searchCache.get(full)!.text : null;
      if (text === null) {
        text = readableText(path.basename(full), await fsp.readFile(full).catch(() => Buffer.alloc(0)));
        if (text === null) continue;
        searchCache.delete(full);
        searchCache.set(full, { stamp, text });
        if (searchCache.size > SEARCH_CACHE_FILES) searchCache.delete(searchCache.keys().next().value!);
      }
      out.push({ file, text });
    }
    return out;
  }

  private async readAsText(full: string, name: string): Promise<{ text: string; sha256: string }> {
    if (!isMeetingText(name)) throw httpError(415, 'Only transcripts and notes can be read here; open the file instead');
    // A Word file is converted whole; anything over the limit is not read into memory at all.
    if ((await fsp.stat(full)).size > MAX_CONVERT_BYTES) throw httpError(413, 'The file is too large to show here; open the file instead');
    const buffer = await fsp.readFile(full);
    const text = readableText(name, buffer);
    if (text === null) throw httpError(415, 'This file cannot be shown as text; open the file instead');
    return { text, sha256: sha256(buffer) };
  }

  // ---- keep, delete, restore: one meeting of an update ------------------------------------------------------------

  async keep(id: string, keep: unknown): Promise<HistoryMeeting> {
    const { update, meeting } = await this.held(id);
    const next = await contextUpdates.keepMeeting(update.id, meeting.key, keep);
    const m = heldMeetings(next).find((x) => x.id === id)!;
    const ws = workspace.getWorkspacePath();
    const materials = await plainFilesIn(path.join(ws, 'context-updates', next.id, 'materials'));
    return summary(next, m, (await meetingFiles(ws, next, m, materials)).present);
  }

  async remove(id: string): Promise<void> {
    if (QUEUED_MEETING_ID.test(id) && await queue.loadMeeting(id).then(() => true, () => false)) {
      throw httpError(409, 'This meeting is still in the queue: remove it from the queue instead');
    }
    const { update, meeting } = await this.held(id);
    await contextUpdates.trashMeeting(update.id, meeting.key, 'user');
  }

  async restore(id: string): Promise<void> {
    const { update, meeting } = await this.held(id);
    await contextUpdates.restoreMeeting(update.id, meeting.key);
    // A recording kept for voices whose time ran out in the trash goes before the meeting is shown again.
    await settleFolder(workspace.getWorkspacePath(), id).catch(() => 0);
  }

  async purge(id: string): Promise<void> {
    const { update, meeting } = await this.held(id);
    await contextUpdates.purgeMeeting(update.id, meeting.key);
  }
}
