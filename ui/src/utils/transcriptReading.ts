import type { LineMove, QueuedMeeting, RecordingState, SpeakerName, SpeakerSuggestion } from '@/types';

/** `speaker`: `Speaker 2`, a label for one recording, when the part is clearly one voice. */
export interface TranscriptPart { time: string; speaker?: string; text: string }

/**
 * The transcript to read of a recording: the final one when there is one, else the live draft. `file` and `sha256` say
 * which recording and transcript; `names` are who its speakers are, as the user named them.
 */
export interface Readable {
  name: string; final: boolean; file: string; sha256: string; names: SpeakerName[];
  /** Remembered voices its speakers sound like, with the speaker model they were made with. */
  suggestions?: SpeakerSuggestion[];
  modelSha?: string | null;
  /** The labels with speech of their own, whose voice can be remembered. */
  rememberable?: string[];
  /** Lines moved to another speaker. */
  moves?: LineMove[];
}

/**
 * One text that can be read of a meeting in the queue, named by its own file (`key`): a recording's final transcript,
 * its live draft, or a transcript or notes added as a file. A recording whose accurate pass stopped part way keeps both
 * its partial transcript and its live draft, each its own source, so the user can read both before choosing.
 */
export interface QueuedSource {
  key: string; kind: 'final' | 'draft' | 'file'; recording: string | null;
  /** Where its reader loads it from: that very file. */
  url: string;
}

const TEXT_FILE = /\.(vtt|txt|md|docx)$/i;

/** What can be read of a meeting in the queue, in order: each recording's final transcript, then its live draft. */
export function queuedSources(meeting: QueuedMeeting): QueuedSource[] {
  const transcriptUrl = (file: string) => `/api/meeting-queue/${meeting.id}/transcripts/${encodeURIComponent(file)}`;
  return meeting.files.flatMap((f): QueuedSource[] => {
    const r = f.recording;
    if (r) {
      return [
        ...(r.transcript && r.transcript_sha256 ? [{ key: r.transcript, kind: 'final' as const, recording: f.name, url: transcriptUrl(r.transcript) }] : []),
        ...(r.draft ? [{ key: r.draft.transcript, kind: 'draft' as const, recording: f.name, url: transcriptUrl(r.draft.transcript) }] : []),
      ];
    }
    const transcriptOfRecording = meeting.files.some((o) => o.recording?.transcript === f.name || o.recording?.draft?.transcript === f.name);
    return TEXT_FILE.test(f.name) && !transcriptOfRecording
      ? [{ key: f.name, kind: 'file', recording: null, url: `/api/meetings/${meeting.id}/text/${encodeURIComponent(f.name)}` }] : [];
  });
}

/**
 * The source to open for `file` (a search hit's or a Read it button's): that very transcript, or else the first one
 * of a recording named so (a link from before sources were named by their file).
 */
export function queuedSourceFor<S extends QueuedSource>(sources: S[], file: string | null | undefined): S | undefined {
  if (!file) return undefined;
  return sources.find((s) => s.key === file) ?? sources.find((s) => s.recording === file);
}

/**
 * What a Read it button of recording `file` opens: its final (or partial) transcript, or its live draft, by the
 * transcript's own file; the recording's name when that text is not there (the reader then opens its first text).
 */
export function readKey(file: string, r: Pick<RecordingState, 'transcript' | 'draft'> | undefined, kind: 'final' | 'draft'): string {
  return (kind === 'draft' ? r?.draft?.transcript : r?.transcript) ?? file;
}

/** The source the reader is on: its file, and its recording, so it stays on that recording when the file goes. */
export interface PickedSource { key: string; recording: string | null }

/** What the reader picks for `file` (a search hit's ?file=, or what a Read it button passes). */
export function pickSource(sources: QueuedSource[], file: string | null | undefined): PickedSource | null {
  const s = queuedSourceFor(sources, file);
  return s ? { key: s.key, recording: s.recording } : null;
}

/**
 * The source to show for what was picked: that very file; when it is gone (the live draft dropped once the accurate
 * transcript was made or chosen), the same recording's text; else the first.
 */
export function shownSource<S extends QueuedSource>(sources: S[], picked: PickedSource | null): S | undefined {
  return (picked && (sources.find((s) => s.key === picked.key) ?? (picked.recording ? sources.find((s) => s.recording === picked.recording) : undefined))) ?? sources[0];
}

/** What can be read of a meeting: of `file`, or of its first recording with something to read. */
export function readableTranscript(meeting: QueuedMeeting, file?: string): Readable | null {
  for (const f of meeting.files) {
    if (!f.recording || (file && f.name !== file)) continue;
    const { transcript, transcript_sha256, draft, speaker_names, speaker_voices, speaker_suggestions, speaker_moves } = f.recording;
    if (transcript && transcript_sha256) {
      // Each is for the transcript with its hash only: a transcript made again starts without.
      const ours = <T extends { transcript_sha256: string }>(x: T | undefined) => (x && x.transcript_sha256 === transcript_sha256 ? x : undefined);
      return {
        name: transcript, final: true, file: f.name, sha256: transcript_sha256, names: ours(speaker_names)?.names ?? [],
        suggestions: ours(speaker_suggestions)?.items ?? [], modelSha: ours(speaker_suggestions)?.model_sha256 ?? null,
        rememberable: (ours(speaker_voices)?.voices ?? []).filter((v) => v.intervals.length > 0).map((v) => v.label),
        moves: ours(speaker_moves)?.moves ?? [],
      };
    }
    if (draft) return { name: draft.transcript, final: false, file: f.name, sha256: draft.transcript_sha256, names: [] };
  }
  return null;
}

/** The speaker labels of a recording's transcript with this hash, from where each speaks alone; none when unknown. */
export function speakerLabelsOf(meeting: QueuedMeeting, file: string, sha256: string): string[] {
  const voices = meeting.files.find((f) => f.name === file)?.recording?.speaker_voices;
  return voices && voices.transcript_sha256 === sha256 ? voices.voices.map((v) => v.label) : [];
}

/** Whether a transcript of this meeting is still being made or waits its turn. */
export function transcriptOnItsWay(meeting: QueuedMeeting): boolean {
  return meeting.files.some((f) => f.recording?.status === 'pending' || f.recording?.status === 'running');
}

/** `00:12:30` as the live transcript shows it, without the hours of a short meeting: `12:30`. */
export const clockLine = (time: string) => time.replace(/^00:/, '');

/**
 * The parts of a transcript file (see `audioTranscriptMarkdown` on the server): a fence around `[start → end]` lines,
 * each followed by its text. Null when the file is not in that form: an empty list means no speech, and that must be true.
 */
export function transcriptParts(markdown: string): TranscriptPart[] | null {
  const lines = markdown.split(/\r?\n/);
  const open = lines.findIndex((line) => /^`{3,}text$/.test(line));
  if (open < 0) return null;
  const fence = lines[open]!.slice(0, -'text'.length);
  const close = lines.indexOf(fence, open + 1);
  if (close < 0) return null;
  const parts: TranscriptPart[] = [];
  for (const line of lines.slice(open + 1, close)) {
    const time = /^(?:#\d+ )?\[(\d\d:\d\d:\d\d) → \d\d:\d\d:\d\d\]( Speaker \d{1,3})?$/.exec(line);
    const last = parts[parts.length - 1];
    if (time) parts.push({ time: time[1]!, ...(time[2] ? { speaker: time[2].trim() } : {}), text: '' });
    else if (line.startsWith('  ') && last) last.text += (last.text ? ' ' : '') + line.trim();
    else if (line.trim()) return null;
  }
  return parts;
}

/**
 * The turns of any readable transcript copy (a recording's, or a WebVTT file's, where a speaker is a name as the file
 * labels it): `[start → end] speaker` lines, each followed by indented text. Null when the text is not in that form, so
 * it is shown as it is.
 */
export function transcriptTurns(markdown: string): TranscriptPart[] | null {
  const lines = markdown.split(/\r?\n/);
  const open = lines.findIndex((line) => /^`{3,}text$/.test(line));
  if (open < 0) return null;
  const fence = lines[open]!.slice(0, -'text'.length);
  const close = lines.indexOf(fence, open + 1);
  if (close < 0) return null;
  const parts: TranscriptPart[] = [];
  for (const line of lines.slice(open + 1, close)) {
    const turn = /^(?:#\d+ )?\[(\d\d:\d\d:\d\d) → \d\d:\d\d:\d\d\](?: (.+))?$/.exec(line);
    const last = parts[parts.length - 1];
    if (turn) {
      const who = turn[2]?.trim();
      parts.push({ time: turn[1]!, ...(who && who !== '(no speaker label)' ? { speaker: who } : {}), text: '' });
    } else if (line.startsWith('  ') && last) last.text += (last.text ? ' ' : '') + line.trim();
    else if (line.trim()) return null;
  }
  return parts;
}
