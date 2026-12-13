import * as path from 'path';
import { promises as fsp } from 'fs';
import { atomicWrite } from '../utils/atomicWrite';
import { workspaceEntry } from '../utils/files';
import { isMeetingId } from './meetingLibrary';
import { parseLineMoves, parseSpeakerNames, parseSpeakerSuggestions, parseSpeakerVoices, type LineMove, type SpeakerName, type SpeakerSuggestions, type SpeakerVoices } from './speakerData';

/**
 * The speakers of a digest's recordings, handed from the meeting queue to the meetings' own folders (issue #517).
 *
 * In the queue a recording knows who its speakers are (the names the user gave) and where each speaks alone (the
 * diarizer's clean stretches, times only): what Remember voice needs. The queue folder is removed once the digest
 * holds the meeting, and the meeting folder is written only when the review is done, so these travel in between in
 * one private file of the digest:
 *
 *   context-updates/<update id>/.meeting-speakers.json
 *
 * - Not update.md and not materials/: agents read those, and the names are already in update.md for them. This holds
 *   only what the folder needs, for the recordings the digest took: names and stretch times, keyed by meeting, the
 *   recording as queued, its file names in the digest and both hashes. Never a voice (embedding) or a consent.
 * - Also the "sounds like" suggestions still open in the queue (not dismissed, not for a named speaker), each bound to
 *   the transcript and the speaker model it was made with: hints the reviewed meeting shows again, never names.
 * - Written by the digest from the copy it pinned when it chose the meetings, before they leave the queue: a retry
 *   keeps what matches that copy and replaces only what differs from it or is missing.
 * - Read when a meeting's folder is written, and checked there against the files actually copied (meetingFolder.ts).
 * - Changed by the user during the review (reviewSpeakers.ts): the names of one recording, under the update's lock,
 *   while the update is not done and the digest has finished moving its meetings in. Those names win at installation
 *   as the queue's names do; a recording named only then is added with no stretches.
 * - Retired once every meeting in it has its folder, or will never get one; it goes with the update when that is deleted.
 * - Bounded: a digest holds at most 20 meetings of at most 10 files each; the stretches are capped as the queue caps them.
 */

const FILE = '.meeting-speakers.json';
const MAX_BYTES = 4 * 1024 * 1024;
const MAX_MEETINGS = 50;
const MAX_RECORDINGS = 20;
const SHA256 = /^[0-9a-f]{64}$/;
const UPDATE_ID = /^CU-\d{4}-\d{4}$/;

export interface HandoffFile { name: string; sha256: string }
export interface HandoffRecording {
  /** The recording as it was queued: its name there and its hash. */
  source: HandoffFile;
  /** Its audio in the digest's materials, when it was kept; null when it left with the queue. */
  audio: HandoffFile | null;
  /** Its transcript in the digest's materials. */
  transcript: HandoffFile;
  names: SpeakerName[];
  /** Where each speaker speaks alone, in seconds; empty when the audio was not kept. */
  voices: SpeakerVoices['voices'];
  /** How long the recording is, in seconds, as its transcription measured it: no stretch may end after it. */
  seconds?: number;
  /** Remembered voices its speakers sound like, still open in the queue: for this transcript and that speaker model only. */
  suggestions?: Omit<SpeakerSuggestions, 'transcript_sha256'>;
  /** Lines the user moved to another speaker in its transcript. */
  moves?: LineMove[];
}
export interface HandoffMeeting { meeting: string; recordings: HandoffRecording[] }
export interface Handoff { schema: 1; update_id: string; meetings: HandoffMeeting[] }

const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {});
const plainName = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 255 && path.basename(v) === v && !v.startsWith('.');

function fileRef(v: unknown): HandoffFile | null {
  const o = obj(v);
  return plainName(o['name']) && typeof o['sha256'] === 'string' && SHA256.test(o['sha256']) ? { name: o['name'], sha256: o['sha256'] } : null;
}

/** A handoff exactly as it should be; anything else is left out (a recording) or refused (the file). */
export function parseHandoff(raw: unknown, updateId: string): Handoff | null {
  const o = obj(raw);
  if (o['schema'] !== 1 || o['update_id'] !== updateId) return null;
  const meetings = parseHandoffMeetings(o['meetings']);
  return meetings ? { schema: 1, update_id: updateId, meetings } : null;
}

/** The meetings of a handoff (or of the digest batch that pins them); null when they are not a list within bounds. */
export function parseHandoffMeetings(raw: unknown): HandoffMeeting[] | null {
  if (!Array.isArray(raw) || raw.length > MAX_MEETINGS) return null;
  const meetings: HandoffMeeting[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    const m = obj(entry);
    if (!isMeetingId(m['meeting']) || seen.has(m['meeting']) || !Array.isArray(m['recordings'])) continue;
    seen.add(m['meeting']);
    const sources = new Set<string>();
    const recordings = m['recordings'].slice(0, MAX_RECORDINGS).flatMap((r): HandoffRecording[] => {
      const x = obj(r);
      const source = fileRef(x['source']);
      const transcript = fileRef(x['transcript']);
      const audio = x['audio'] === null ? null : fileRef(x['audio']);
      if (!source || !transcript || (x['audio'] !== null && !audio) || sources.has(source.name)) return [];
      const voices = parseSpeakerVoices({ transcript_sha256: transcript.sha256, voices: x['voices'] });
      if (!voices) return [];
      sources.add(source.name);
      const seconds = typeof x['seconds'] === 'number' && Number.isFinite(x['seconds']) && x['seconds'] > 0 ? x['seconds'] : undefined;
      // Bound to this transcript: suggestions made for another one are never read as this one's.
      const hints = x['suggestions'] && typeof x['suggestions'] === 'object' ? parseSpeakerSuggestions({ ...obj(x['suggestions']), transcript_sha256: transcript.sha256 }) : undefined;
      const moves = parseLineMoves(x['moves']);
      return [{
        source, audio, transcript, names: parseSpeakerNames(x['names']), voices: audio ? voices.voices : [], ...(seconds !== undefined ? { seconds } : {}),
        ...(hints?.items.length ? { suggestions: { model_sha256: hints.model_sha256, items: hints.items } } : {}),
        ...(moves.length ? { moves } : {}),
      }];
    });
    if (recordings.length) meetings.push({ meeting: m['meeting'], recordings });
  }
  return meetings;
}

/** A recording's evidence in one canonical form: what two copies must agree on, field by field. */
const evidence = (r: HandoffRecording) => JSON.stringify([r.source, r.audio, r.transcript, r.names, r.voices, r.seconds ?? null, r.suggestions ?? null, r.moves ?? []]);

/** Whether `have` holds every recording `want` hands over for the same meeting, exactly as pinned (hashes, names, length, stretches). */
const covers = (have: HandoffMeeting | undefined, want: HandoffMeeting) => Boolean(have && want.recordings.every((r) => have.recordings.some((h) => evidence(h) === evidence(r))));

/** The handoff's path, in the update's folder, never through a link. Null when that folder is not there. */
async function handoffPath(ws: string, updateId: string): Promise<string | null> {
  if (!UPDATE_ID.test(updateId)) throw new Error('Invalid context update id');
  // Only "not there" means no folder: any other problem (a link, a passing error) is passed on, never taken for absence.
  const dir = await workspaceEntry(ws, path.join(ws, 'context-updates', updateId)).catch((err: NodeJS.ErrnoException) => {
    if (err.code === 'ENOENT') return null;
    throw err;
  });
  return dir ? path.join(dir, FILE) : null;
}

/**
 * The update's handoff: `none` when there is no file, `damaged` when one is there but cannot be trusted. A file that
 * cannot be read now (anything but "not there") is an error, never taken for absence: a passing problem must not
 * install a meeting without its stretches, nor let the file be removed.
 */
export async function handoffState(ws: string, updateId: string): Promise<{ state: 'none' } | { state: 'damaged' } | { state: 'ok'; handoff: Handoff }> {
  const file = await handoffPath(ws, updateId);
  if (!file) return { state: 'none' };
  const st = await fsp.lstat(file).catch((err: NodeJS.ErrnoException) => { if (err.code === 'ENOENT') return null; throw err; });
  if (!st) return { state: 'none' };
  if (!st.isFile()) throw new Error(`${FILE} of ${updateId} is not a file`);
  if (st.size > MAX_BYTES) return { state: 'damaged' };
  const raw = await fsp.readFile(file, 'utf-8');
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return { state: 'damaged' }; }
  const handoff = parseHandoff(parsed, updateId);
  return handoff ? { state: 'ok', handoff } : { state: 'damaged' };
}

/** The update's handoff, checked; null when there is none or it cannot be trusted. Throws when it cannot be read now. */
export async function readHandoff(ws: string, updateId: string): Promise<Handoff | null> {
  const found = await handoffState(ws, updateId);
  return found.state === 'ok' ? found.handoff : null;
}

/**
 * Makes sure the handoff holds `meetings` (the copy the digest pinned when it chose them): an entry that matches the
 * pinned copy is kept, one that differs from it or is missing (a partial write, a damaged file) is written from the
 * pinned copy; other meetings already in it stay. Checked again after
 * writing: an error means the evidence is not handed over, and the caller must not release the queue.
 */
export async function writeHandoff(ws: string, updateId: string, meetings: HandoffMeeting[]): Promise<void> {
  // In the form a read gives, so a copy read back compares equal to what was meant.
  const want = (parseHandoffMeetings(meetings) ?? []).map((m) => ({ ...m, recordings: m.recordings.filter((r) => r.names.length || r.voices.length || r.suggestions || r.moves?.length) })).filter((m) => m.recordings.length);
  if (!want.length) return;
  const found = await handoffState(ws, updateId);
  const have = found.state === 'ok' ? found.handoff.meetings : [];
  const missing = want.filter((m) => !covers(have.find((h) => h.meeting === m.meeting), m));
  if (!missing.length) return;
  const file = await handoffPath(ws, updateId);
  if (!file) throw new Error(`The folder of ${updateId} is not there`);
  const merged = [...have.filter((h) => !missing.some((m) => m.meeting === h.meeting)), ...missing];
  const content = JSON.stringify({ schema: 1, update_id: updateId, meetings: merged.slice(0, MAX_MEETINGS) } satisfies Handoff);
  if (Buffer.byteLength(content) > MAX_BYTES) throw new Error('The speakers of this digest are too many to hand over');
  await atomicWrite(file, `${content}\n`);
  const check = await readHandoff(ws, updateId);
  if (!check || want.some((m) => !covers(check.meetings.find((h) => h.meeting === m.meeting), m))) throw new Error(`The speakers of ${updateId} could not be handed over`);
}

/** Removes the meetings that no longer need it; the file goes with the last one. Nothing is removed while it cannot be read. */
export async function retireHandoff(ws: string, updateId: string, settled: (meeting: string) => Promise<boolean>): Promise<void> {
  const found = await handoffState(ws, updateId);
  const file = await handoffPath(ws, updateId);
  if (!file || found.state === 'none') return;
  if (found.state === 'damaged') {
    // One that cannot be trusted is never used, so it is only in the way.
    await fsp.rm(file, { force: true });
    return;
  }
  const handoff = found.handoff;
  const left: HandoffMeeting[] = [];
  for (const m of handoff.meetings) if (!await settled(m.meeting)) left.push(m);
  if (left.length === handoff.meetings.length) return;
  if (!left.length) await fsp.rm(file, { force: true });
  else await atomicWrite(file, `${JSON.stringify({ ...handoff, meetings: left })}\n`);
}

/**
 * Puts one recording of one meeting in the handoff as given, replacing the entry for the same recording (by its name as
 * queued) and keeping everything else. Unlike writeHandoff, a recording with no names stays: a name taken back during
 * the review must not come back from the queue's names at installation. The caller holds the update's lock. A handoff
 * that cannot be trusted is refused, never written over: it may be repaired.
 */
export async function putHandoffRecording(ws: string, updateId: string, meeting: string, recording: HandoffRecording): Promise<void> {
  const found = await handoffState(ws, updateId);
  if (found.state === 'damaged') throw new Error(`The speakers file of ${updateId} cannot be read`);
  const have = found.state === 'ok' ? found.handoff.meetings : [];
  const entry = have.find((m) => m.meeting === meeting);
  if (!entry && have.length >= MAX_MEETINGS) throw new Error('The speakers of this digest are too many to hand over');
  const recordings = entry ? entry.recordings.filter((r) => r.source.name !== recording.source.name) : [];
  if (recordings.length >= MAX_RECORDINGS) throw new Error('This meeting has too many recordings to hand over');
  const at = entry ? entry.recordings.findIndex((r) => r.source.name === recording.source.name) : -1;
  // In its place when it was there, so a reload lists the recordings in the same order.
  const next = at >= 0 ? entry!.recordings.map((r, i) => (i === at ? recording : r)) : [...recordings, recording];
  const meetings = entry ? have.map((m) => (m.meeting === meeting ? { meeting, recordings: next } : m)) : [...have, { meeting, recordings: next }];
  const file = await handoffPath(ws, updateId);
  if (!file) throw new Error(`The folder of ${updateId} is not there`);
  const content = JSON.stringify({ schema: 1, update_id: updateId, meetings } satisfies Handoff);
  if (Buffer.byteLength(content) > MAX_BYTES) throw new Error('The speakers of this digest are too many to hand over');
  await atomicWrite(file, `${content}\n`);
  const check = (await readHandoff(ws, updateId))?.meetings.find((m) => m.meeting === meeting)?.recordings.find((r) => r.source.name === recording.source.name);
  if (!check || JSON.stringify(check.names) !== JSON.stringify(recording.names)) throw new Error(`The speakers of ${updateId} could not be saved`);
}
