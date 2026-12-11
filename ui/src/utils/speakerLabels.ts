import { readableTranscript, type Readable } from './transcriptReading';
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
 * The source of a reviewed meeting's transcript on the page: the current Transcribe again version's speakers when they
 * are of the recording shown, else the recording's original transcript (v1). None when neither is there.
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
    return { kind: 'original', source: { kind: 'folder', meeting: input.meeting, version: 'v1', recording: o.recording, transcript_sha256: o.transcript_sha256 }, editable, labels: o.labels.map((l) => l.label) };
  }
  return null;
}

/** The SHA-256 of a text as UTF-8, in hex: what a source's `transcript_sha256` is. */
export async function textSha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
