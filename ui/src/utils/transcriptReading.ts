import type { LineMove, QueuedMeeting, SpeakerName, SpeakerSuggestion } from '@/types';
import { NO_SPEAKER_LABEL, speakerLabelOf, transcriptTurnList } from '../../../server/src/utils/transcriptTurns';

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

/** What can be read of a meeting: of `file`, or of its first recording with something to read. */
export function readableTranscript(meeting: QueuedMeeting, file?: string): Readable | null {
  for (const f of meeting.files) {
    if (!f.recording || (file && f.name !== file)) continue;
    const { transcript, transcript_sha256, draft, speaker_names, speaker_voices, speaker_suggestions, speaker_moves } = f.recording;
    if (transcript && transcript_sha256) {
      // Each is for the transcript with its hash only: a transcript made again starts without.
      const ours = <T extends { transcript_sha256: string }>(x: T | undefined) => (x && x.transcript_sha256 === transcript_sha256 ? x : undefined);
      // What the moved lines do to the voices, as the server worked it out: a label left without speech of its own is
      // not offered Remember voice, and a suggestion that may rest on a moved line is not offered.
      const silent = new Set(ours(speaker_moves)?.silent ?? []);
      const touched = new Set(ours(speaker_moves)?.touched ?? []);
      return {
        name: transcript, final: true, file: f.name, sha256: transcript_sha256, names: ours(speaker_names)?.names ?? [],
        suggestions: (ours(speaker_suggestions)?.items ?? []).filter((x) => !touched.has(x.label)), modelSha: ours(speaker_suggestions)?.model_sha256 ?? null,
        rememberable: (ours(speaker_voices)?.voices ?? []).filter((v) => v.intervals.length > 0 && !silent.has(v.label)).map((v) => v.label),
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
 * each followed by its text. A part without a label (`(no speaker label)`, or nothing) is a part of its own, with no
 * speaker. Null when the file is not in that form (a speaker named otherwise is not ours): an empty list means no
 * speech, and that must be true. The same header grammar as the server's (transcriptTurns.ts), so a part's place is
 * the same on both sides.
 */
export function transcriptParts(markdown: string): TranscriptPart[] | null {
  const turns = transcriptTurnList(markdown, true);
  if (!turns) return null;
  const parts: TranscriptPart[] = [];
  for (const t of turns) {
    const speaker = speakerLabelOf(t.who);
    if (t.who && !speaker && t.who !== NO_SPEAKER_LABEL) return null;
    parts.push({ time: t.start, ...(speaker ? { speaker } : {}), text: t.text });
  }
  return parts;
}

/**
 * The turns of any readable transcript copy (a recording's, or a WebVTT file's, where a speaker is a name as the file
 * labels it): `[start → end] speaker` lines, each followed by indented text. Null when the text is not in that form, so
 * it is shown as it is.
 */
export function transcriptTurns(markdown: string): TranscriptPart[] | null {
  const turns = transcriptTurnList(markdown, true);
  return turns ? turns.map((t) => ({ time: t.start, ...(t.who && t.who !== NO_SPEAKER_LABEL ? { speaker: t.who } : {}), text: t.text })) : null;
}
