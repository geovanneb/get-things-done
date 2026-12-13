import * as path from 'path';
import { createHash } from 'crypto';
import { promises as fsp } from 'fs';
import type { ContextUpdate, DigestRecording, UpdateStatus } from './contextUpdateService';
import { handedRecording } from './meetingFolder';
import { heldMeetings, recordedHash, type HeldMeeting } from './meetingLibrary';
import { checkedNames, recordingName } from './meetingVersions';
import { labelsWithMoves, liveMoves, parseSpeakerNames, voicesWithMoves, writtenParts, type LineMove, type SpeakerName, type SpeakerSuggestion, type SpeakerVoices } from './speakerData';
import { handoffState, putHandoffRecording, readHandoff, type HandoffRecording } from './speakerHandoff';
import { meetingTextKept } from './meetingTextSetting';
import { readWavFormat, WavError } from './transcription/wav';
import { fileInside } from '../utils/files';
import { decodeText } from '../utils/transcript';

/**
 * Naming speakers, and remembering voices, while a meeting's context update is still waiting for its review (ready,
 * analyzing, in review, approved or applying): the third place a recording's speakers can be named, between the
 * queue (before the digest) and the meeting's own folder (after the review is done).
 *
 * The source is one recording of one digest meeting held by one open update, bound to the update id, the meeting id,
 * the recording as queued, its transcript in the update's materials (name and hash, checked against the bytes) and,
 * for Listen and Remember voice only, its audio there with the hash the digest recorded. Names are written to the
 * update's private speakers file (speakerHandoff.ts) under the update's lock, so when the review is done the meeting
 * folder's v1 gets them exactly as it gets the names given in the queue (meetingFolder.ts originalsOf). Nothing an
 * agent reads changes: update.md, materials/ and the meeting records stay as they are.
 */

/** The statuses in which a digest's meetings are still held by the update's materials and can be named there. */
export const REVIEW_STATUSES: readonly UpdateStatus[] = ['ready', 'analyzing', 'in_review', 'approved', 'applying'];

function httpError(status: number, message: string): Error {
  return Object.assign(new Error(message), { statusCode: status });
}

const SHA256 = /^[0-9a-f]{64}$/;

/** One recording of a meeting in review, as it stands now. */
export interface ReviewRecording {
  meeting: HeldMeeting;
  recording: DigestRecording;
  /** Its entry in the speakers file, when there is one for exactly this recording, transcript and audio. */
  handed: HandoffRecording | undefined;
  /** The labels its transcript really has, and any a line moved in the queue went to. */
  labels: string[];
  /** The names it has now: the speakers file's, else the queue's; only labels the transcript has. */
  names: SpeakerName[];
  /** Where each speaker speaks alone, only when the audio is held with its recorded hash and every stretch fits it. */
  voices: SpeakerVoices['voices'];
  /** Lines moved in the queue that still fit the transcript (never changed during review). */
  moves: LineMove[];
  /** Its audio in the update's materials, with the hash the digest recorded for it; null when not held. Bytes not checked here. */
  audio: { path: string; name: string; sha256: string } | null;
}

/** The recordings a digest meeting brought, as its update recorded them: only those with usable hashes. */
function recordingsOf(u: ContextUpdate, m: HeldMeeting): DigestRecording[] {
  if (m.origin !== 'digest') return [];
  return (u.digest_meetings.find((d) => d.id === m.id)?.recordings ?? []).filter((r) => SHA256.test(r.source_sha256) && SHA256.test(r.transcript_sha256));
}

/** Why this update's meeting cannot be named here; null when it can. A done update names on the meeting's own folder. */
function refusal(u: ContextUpdate, m: HeldMeeting | undefined): Error | null {
  if (u.status === 'done') return httpError(409, 'This review is done: name the speakers on the meeting\'s page, from its own folder');
  if (!REVIEW_STATUSES.includes(u.status)) return httpError(409, `Speakers cannot be named while the update is "${u.status}"`);
  if (!m || m.origin !== 'digest' || !m.linkable) return httpError(404, 'This update holds no such meeting from the meeting queue');
  if (u.deleted_meetings.some((d) => d.meeting === m.key)) return httpError(410, 'This meeting was deleted');
  return null;
}

/** A plain file of the update's materials, or null. */
async function material(ws: string, u: ContextUpdate, name: string): Promise<string | null> {
  const full = await fileInside(path.join(ws, 'context-updates', u.id, 'materials'), name).catch(() => null);
  if (!full) return null;
  return (await fsp.lstat(full).then((st) => st.isFile(), () => false)) ? full : null;
}

/**
 * One recording as it stands now, after checking it may be named here: the update is open, the meeting is one of its
 * digest's, and the transcript in materials/ is the one the digest recorded, byte for byte. `transcriptSha`, when
 * given, is what the page saw: anything else is stale.
 */
export async function readReviewRecording(ws: string, u: ContextUpdate, meetingId: string, recording: string, transcriptSha?: string): Promise<ReviewRecording> {
  const m = heldMeetings(u).find((h) => h.id === meetingId);
  const why = refusal(u, m);
  if (why) throw why;
  const r = recordingsOf(u, m!).find((x) => x.source === recording);
  if (!r) throw httpError(404, 'This meeting has no such recording');
  if (transcriptSha !== undefined && transcriptSha !== r.transcript_sha256) throw httpError(409, 'The transcript changed meanwhile; look again');
  const file = await material(ws, u, r.transcript);
  if (!file) throw httpError(409, 'This recording\'s transcript is not in the update any more; look again');
  const bytes = await fsp.readFile(file);
  // The bytes on disk, not only the hash the digest recorded: a transcript edited in materials/ is not the one named.
  // Hashed from the very bytes its labels are read from: one read, so both are of the same text.
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  if (sha256 !== r.transcript_sha256) throw httpError(409, 'The transcript changed meanwhile; look again');
  const text = decodeText(bytes) ?? '';
  // A speakers file that cannot be read now is an error, never taken for one without names.
  const handoff = await readHandoff(ws, u.id).catch(() => { throw httpError(409, 'The speakers of this update cannot be read now; try again'); });
  const handed = handedRecording(handoff?.meetings.find((h) => h.meeting === meetingId), r);
  // Lines moved in the queue still count (no line is moved during review): a new speaker is a label, and a moved
  // line's time is no clean speech of the label it left.
  const moves = liveMoves(writtenParts(text), handed?.moves ?? []);
  const labels = labelsWithMoves(text, moves);
  const names = parseSpeakerNames(handed ? handed.names : r.speaker_names ?? []).filter((n) => labels.has(n.label));
  // The audio, only when the update still holds it with the hash the digest recorded (Keep recordings): else naming only.
  const audioFile = r.file && recordedHash(u, r.file) === r.source_sha256 ? await material(ws, u, r.file) : null;
  const audio = audioFile && r.file ? { path: audioFile, name: r.file, sha256: r.source_sha256 } : null;
  let voices: SpeakerVoices['voices'] = [];
  if (audio && handed?.audio && handed.audio.sha256 === r.source_sha256 && handed.voices.length) {
    // The same rule as at installation: the length is known, from the WAV's own header when it is one, and every
    // stretch lies within it, for a label the transcript has.
    const wav = path.extname(audio.name).toLowerCase() === '.wav' ? await readWavFormat(audio.path).catch((err: unknown) => (err instanceof WavError ? null : Promise.reject(err))) : undefined;
    const length = wav === null ? undefined : wav ? Math.min(wav.duration, handed.seconds ?? wav.duration) : handed.seconds;
    const fits = handed.voices.every((v) => labels.has(v.label) && v.intervals.every(([, end]) => length !== undefined && end <= length + 0.5));
    if (fits) voices = voicesWithMoves(handed.voices, text, moves);
  }
  return { meeting: m!, recording: r, handed, labels: [...labels].sort((a, b) => Number(a.slice(8)) - Number(b.slice(8))), names, voices, moves, audio };
}

/** A recording of a meeting in review, as its page names it (the same shape as a reviewed meeting's originals). */
export interface ReviewOriginalView {
  recording: string;
  file: string;
  audio: string | null;
  transcript: string;
  transcript_sha256: string;
  labels: { label: string; seconds: number; can_remember: boolean }[];
  names: SpeakerName[];
  audio_kept: boolean;
  timings: boolean;
  shown: boolean;
  /** A meeting in review shows no "Sounds like" suggestions here (they travel with the digest to the reviewed meeting). */
  suggestions: SpeakerSuggestion[];
  model_sha256: null;
  /** Lines moved in the queue, as they count here; none can be moved during review. */
  moves: LineMove[];
  /** Named during the review: the update the names go to. */
  review: { update: string };
  /**
   * The meeting will get a folder of its own when the review is done (its update keeps meeting text or recordings, or
   * Meetings keep transcripts), so the names reach it. False: the names serve listening and remembering voices now and
   * go with the update's materials, unless meeting text is kept by then.
   */
  folder_expected: boolean;
  /** Names can be saved now. False with `blocked` saying why. */
  editable: boolean;
  /** Why names cannot be saved now: the update's speakers file is damaged, or the digest is still moving its meetings in. */
  blocked: 'damaged' | 'digest' | null;
}

/** The recordings of a meeting in an open update that can be named now; empty when none (or not this kind of meeting). */
export async function reviewOriginals(ws: string, u: ContextUpdate, meetingId: string, options: { digestMoving: boolean }): Promise<ReviewOriginalView[]> {
  const m = heldMeetings(u).find((h) => h.id === meetingId);
  if (refusal(u, m)) return [];
  // As keepMeetingText decides at approval: the setting can still change until then.
  const folderExpected = u.keep_meeting_text || u.keep_recordings || await meetingTextKept();
  // A save would be refused: say so instead of offering a panel where every click fails.
  const damaged = (await handoffState(ws, u.id).catch(() => ({ state: 'damaged' as const }))).state === 'damaged';
  const blocked = damaged ? 'damaged' as const : options.digestMoving ? 'digest' as const : null;
  const out: ReviewOriginalView[] = [];
  for (const r of recordingsOf(u, m!)) {
    const found = await readReviewRecording(ws, u, meetingId, r.source).catch(() => null);
    if (!found || !found.labels.length) continue;
    out.push({
      // The page lists a recording by the audio name its digest gave it, held or not; without one, by its transcript.
      recording: r.source, file: r.file ?? r.transcript, audio: found.audio?.name ?? null, transcript: r.transcript, transcript_sha256: r.transcript_sha256,
      labels: found.labels.map((label) => {
        const voice = found.voices.find((v) => v.label === label);
        return { label, seconds: voice?.seconds ?? 0, can_remember: Boolean(voice?.intervals.length) };
      }),
      names: found.names, audio_kept: Boolean(found.audio), timings: found.voices.some((v) => v.intervals.length > 0),
      // The update's materials hold one text per recording: the page shows this very transcript.
      shown: true,
      suggestions: [], model_sha256: null, moves: found.moves,
      review: { update: u.id }, folder_expected: folderExpected, editable: blocked === null, blocked,
    });
  }
  return out;
}

/**
 * Names speakers of one recording of a meeting in review: `{ "Speaker 2": { name, ref } }`, null to take a name back.
 * The caller holds the update's lock and passes the update as read under it. Only labels the transcript has, only for
 * the transcript the page showed (`transcript_sha256`, checked against the bytes). Written to the speakers file, which
 * the meeting's folder reads when the review is done; the meeting record and its confirmation are not touched.
 */
export async function nameReviewSpeakers(ws: string, u: ContextUpdate, meetingId: string, target: { recording: unknown; transcript_sha256: unknown }, rawNames: unknown): Promise<{ before: SpeakerName[]; after: SpeakerName[]; found: ReviewRecording }> {
  const recording = recordingName(target.recording);
  if (typeof target.transcript_sha256 !== 'string' || !SHA256.test(target.transcript_sha256)) throw httpError(400, 'Invalid transcript_sha256');
  const asked = checkedNames(rawNames);
  const found = await readReviewRecording(ws, u, meetingId, recording, target.transcript_sha256);
  const labels = new Set(found.labels);
  const named = new Map(found.names.map((n) => [n.label, n] as const));
  for (const [label, value] of Object.entries(asked)) {
    if (!labels.has(label)) throw httpError(400, `This transcript has no ${label}`);
    if (value === null) named.delete(label);
    else named.set(label, { label, ...value });
  }
  const after = [...named.values()].sort((a, b) => Number(a.label.slice(8)) - Number(b.label.slice(8)));
  const r = found.recording;
  // Its entry as it is, with the names changed; a recording named only now gets one with no stretches.
  const entry: HandoffRecording = found.handed
    ? { ...found.handed, names: after }
    : { source: { name: r.source, sha256: r.source_sha256 }, audio: r.file ? { name: r.file, sha256: r.source_sha256 } : null, transcript: { name: r.transcript, sha256: r.transcript_sha256 }, names: after, voices: [] };
  await putHandoffRecording(ws, u.id, meetingId, entry).catch((err: Error) => { throw httpError(409, err.message); });
  return { before: found.names, after, found: { ...found, names: after, handed: entry } };
}
