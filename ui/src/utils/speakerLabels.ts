import { readableTranscript, type Readable } from './transcriptReading';
import type { SpeakerRow } from './voiceprints';
import type { OriginalSpeakers, QueuedMeeting, VersionSpeakers, VoiceSource } from '@/types';

/**
 * Which transcript a speaker label on the page belongs to, and whether it can be named there by clicking it. Naming writes to exactly one source: a queued recording's transcript, a Transcribe again version,
 * or a reviewed meeting's original transcript of one recording, each with the transcript's hash. Everything that
 * holds state for a source (the open editor, the first words, the clip, a pending consent) is keyed by all of it.
 */

/**
 * One key per source a name is written to: every part the write is bound to. Two recordings that share a transcript
 * (same hash, same "Speaker 1") get different keys, and a transcript made again at the same file gets a new one.
 */
export function namingSourceKey(source: VoiceSource): string {
  if (source.kind === 'review') return JSON.stringify(['review', source.update, source.meeting, source.recording, source.transcript_sha256]);
  return JSON.stringify(source.kind === 'queue'
    ? ['queue', source.meeting, source.file, source.transcript_sha256]
    : ['folder', source.meeting, source.version, source.recording ?? '', source.transcript_sha256]);
}

/** What a transcript's labels can do on the page: the labels the source allows, and whether naming is possible now. */
export interface LabelNaming {
  /** The labels of the source: the server's for a reviewed meeting, else those of the verified transcript text. */
  labels: readonly string[];
  /** Names can be written to this source (not in a digest, not deleted, not a live draft). */
  editable: boolean;
  /** The text on the page is the transcript with the source's hash: its labels are the source's labels. */
  verified: boolean;
}

/**
 * Whether a label in the transcript opens naming (`name`) or is only read (`read`). Only a label of the source, only
 * while the text shown is that very transcript and only where names can be written; anything else (a live draft, a
 * meeting in a digest, a name an imported file gave a speaker, a text that changed under the page) stays plain text.
 */
export function labelTarget(label: string | undefined, naming: LabelNaming | null): 'name' | 'read' {
  if (!label || !naming || !naming.editable || !naming.verified) return 'read';
  return naming.labels.includes(label) ? 'name' : 'read';
}

/**
 * The labels to name: those the server lists for the source when it does, else the labels of the transcript text, but
 * only once that text is verified to be the source's (an unverified text names nothing).
 */
export function namingLabels(listed: readonly string[] | undefined, parsed: readonly string[], verified: boolean): string[] {
  if (listed) return [...listed];
  return verified ? [...new Set(parsed)] : [];
}

/**
 * The source of a queued meeting's text shown for `file`: a recording's final transcript, named while the meeting is
 * not in a digest. A live draft, notes or an added transcript file have none: their labels are only read.
 */
export function queueNaming(meeting: QueuedMeeting, file: string): { source: VoiceSource; editable: boolean; readable: Readable } | null {
  const readable = readableTranscript(meeting, file);
  if (!readable?.final) return null;
  return {
    source: { kind: 'queue', meeting: meeting.id, file: readable.file, transcript_sha256: readable.sha256 },
    editable: !meeting.in_digest,
    readable,
  };
}

/**
 * The source of a held meeting's transcript on the page: the current Transcribe again version's speakers when they
 * are of the recording shown, else the recording's original transcript (v1), or, while the meeting's update waits for
 * review, that recording in the update. None when neither is there.
 */
export function heldNaming(input: {
  meeting: string; deleted: boolean;
  version: { id: string; speakers: VersionSpeakers } | null;
  original: OriginalSpeakers | null;
}): { kind: 'version' | 'original'; source: VoiceSource; editable: boolean; labels: string[] } | null {
  const editable = !input.deleted;
  if (input.version) {
    const s = input.version.speakers;
    return { kind: 'version', source: { kind: 'folder', meeting: input.meeting, version: input.version.id, transcript_sha256: s.transcript_sha256 }, editable, labels: s.labels.map((l) => l.label) };
  }
  if (input.original) {
    const o = input.original;
    // While its update waits for review: named into that update, bound to it as well as to the recording and transcript.
    // The server says when a save would be refused (a damaged speakers file, a digest still moving in): read only then.
    if (o.review) return { kind: 'original', source: { kind: 'review', update: o.review.update, meeting: input.meeting, recording: o.recording, transcript_sha256: o.transcript_sha256 }, editable: editable && o.editable !== false, labels: o.labels.map((l) => l.label) };
    return { kind: 'original', source: { kind: 'folder', meeting: input.meeting, version: 'v1', recording: o.recording, transcript_sha256: o.transcript_sha256 }, editable, labels: o.labels.map((l) => l.label) };
  }
  return null;
}

/** The header the server sends a reviewed meeting's text with: the SHA-256 of the file the text was decoded from. */
export const SOURCE_DIGEST_HEADER = 'X-Source-SHA256';

/** The SHA-256 of bytes, in hex: what a source's `transcript_sha256` is. */
export async function bytesSha256(bytes: ArrayBuffer): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * A transcript as the page received it: its text (UTF-8, a byte order mark dropped) and whether it is the transcript
 * with `expected`. The hash is taken of the bytes before decoding, so a mark or line endings do not change it; a text
 * the server decoded first (UTF-16, a mark) counts by the hash the server sends of the file it read (`served`). Any
 * other text, such as a file changed since its names were saved, is not the source's: its labels stay read-only.
 */
export async function readTranscript(bytes: ArrayBuffer, expected: string | null, served: string | null): Promise<{ text: string; verified: boolean }> {
  const text = new TextDecoder('utf-8').decode(bytes);
  if (!expected) return { text, verified: false };
  return { text, verified: served === expected || (await bytesSha256(bytes)) === expected };
}

/**
 * Whether a consent asked for `asking` may still be given: its speaker can still have their voice remembered here (the
 * source is still writable, recognition is on, there is clear speech) and is still named as the person the dialog shows.
 */
export function consentStillAllowed(asking: Pick<SpeakerRow, 'label' | 'named'>, rows: readonly Pick<SpeakerRow, 'label' | 'named' | 'canRemember'>[]): boolean {
  const row = rows.find((r) => r.label === asking.label);
  return Boolean(row?.canRemember && asking.named && row.named?.ref === asking.named.ref && row.named?.name === asking.named.name);
}

/**
 * A speaker's row shown on its own, away from the transcript it names (a list of voices to remember): it acts on a
 * voice only once the user can check it, from the verified transcript's first words and Listen. `failed` when the
 * transcript was read (or could not be) and still gives nothing to check.
 */
export function compactRowGate(input: { evidence: boolean; read: boolean; error: boolean }): { act: boolean; failed: boolean } {
  return { act: input.evidence, failed: !input.evidence && (input.read || input.error) };
}
