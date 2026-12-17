import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { createHash } from 'crypto';
import { MeetingDigestService, movesFor, namesFor, voicesFor, type QueuedMeeting, type RecordingState } from '../meetingDigestService';
import { readFolder, type FolderVersion, type OriginalSpeakers } from '../meetingFolder';
import { readVersionFile, withFolderLock } from '../meetingVersions';
import { labelsWithMoves, moveTouchesVoice, voicesWithMoves, type SpeakerVoices } from '../speakerData';
import { canonicalMeetingId, heldMeetings, QUEUED_MEETING_ID } from '../meetingLibrary';
import { ContextUpdateService } from '../contextUpdateService';
import { ProfileService } from '../profileService';
import { StakeholderService } from '../stakeholderService';
import { SPEAKER_MODEL, TranscriptionModelService } from '../transcriptionModels';
import { TranscriptionEngine, type RecordingVoice } from '../transcription/engine';
import { convertToWav } from '../transcription/convert';
import { centroid, cosine, secondsOf, type Interval } from '../transcription/voices';
import { WorkspaceService } from '../workspace';
import { hashFile } from '../../utils/fileHash';
import { fileInside, topLevelName } from '../../utils/files';
import type { SpeakerName } from '../speakerData';
import { MATCH_RULES, suggestSpeakers, type KnownVoice } from './matching';
import { CONSENT_VERSION, consentText, printVoice, sampleKey, VOICE_REF, VoiceprintStore, type Consent, type HeldSample, type MovedBinding, type SampleSource, type Snapshot, type VoiceSample } from './store';
import { MeetingHistoryService, originalsView, type HistoryMeeting } from '../meetingHistoryService';
import { correctionChain } from '../meetingCorrections';
import { EventEmitter } from 'events';
import { readReviewRecording } from '../reviewSpeakers';

/**
 * Recognize known voices (issue #287, docs/voiceprints.md): remembers a stakeholder's voice with their consent, from
 * speakers the user named, and suggests their name when a transcription hears it again. Suggestions only: a name is
 * given by the user's click, never by this service.
 */

/** The embedding model voices are made with: prints made with another one are stale and never compared. */
export const VOICE_MODEL = { id: SPEAKER_MODEL.id, sha256: SPEAKER_MODEL.files[1]!.sha256 };

/** Notices for the dashboard when remembered voices change (they live outside the workspace, so no file watch sees them). */
export const voiceprintEvents = new EventEmitter();

function httpError(status: number, message: string): Error {
  return Object.assign(new Error(message), { statusCode: status });
}

/**
 * Where speakers were confirmed: a recording in the queue, or a kept meeting's folder: a Transcribe again version, or,
 * with `recording` (its name as queued), one recording's original transcript in the reviewed version. `review`: one
 * recording (as queued) of a meeting whose context update still waits for its review (reviewSpeakers.ts).
 */
export type VoiceSourceRef = { kind: 'queue'; meeting: string; file: string; transcript_sha256: string } | { kind: 'folder'; meeting: string; version: string; recording?: string; transcript_sha256: string }
  | { kind: 'review'; update: string; meeting: string; recording: string; transcript_sha256: string };

/** A source from a request, checked before anything is read with it. */
export function parseVoiceSource(input: unknown): VoiceSourceRef {
  const o = (input && typeof input === 'object' && !Array.isArray(input) ? input : {}) as Record<string, unknown>;
  const sha = o['transcript_sha256'];
  if (typeof sha !== 'string' || !/^[0-9a-f]{64}$/.test(sha)) throw httpError(400, 'Invalid transcript_sha256');
  // Ids are rebuilt from their numbers: nothing of the request's text reaches a path.
  const meeting = canonicalMeetingId(o['meeting']);
  if (o['kind'] === 'queue') {
    if (!meeting || !QUEUED_MEETING_ID.test(meeting)) throw httpError(400, 'Invalid meeting');
    return { kind: 'queue', meeting, file: topLevelName(o['file'] as string), transcript_sha256: sha };
  }
  if (o['kind'] === 'folder') {
    if (!meeting) throw httpError(400, 'Invalid meeting');
    const version = typeof o['version'] === 'string' ? /^v(\d{1,4})$/.exec(o['version']) : null;
    if (!version) throw httpError(400, 'Invalid version');
    const recording = o['recording'] === undefined ? undefined : topLevelName(o['recording'] as string);
    if (recording?.startsWith('.')) throw httpError(400, 'Invalid recording');
    return { kind: 'folder', meeting, version: `v${Number(version[1])}`, ...(recording !== undefined ? { recording } : {}), transcript_sha256: sha };
  }
  if (o['kind'] === 'review') {
    if (!meeting || !QUEUED_MEETING_ID.test(meeting)) throw httpError(400, 'Invalid meeting');
    const update = typeof o['update'] === 'string' ? /^CU-(\d{4})-(\d{4})$/.exec(o['update']) : null;
    if (!update) throw httpError(400, 'Invalid update');
    const recording = topLevelName(o['recording'] as string);
    if (recording.startsWith('.')) throw httpError(400, 'Invalid recording');
    return { kind: 'review', update: `CU-${update[1]}-${update[2]}`, meeting, recording, transcript_sha256: sha };
  }
  throw httpError(400, 'Invalid source: queue, folder or review');
}

/** Whether a label's clean stretches are still exactly `intervals`. */
function sameIntervals(voices: SpeakerVoices['voices'], label: string, intervals: readonly [number, number][]): boolean {
  return JSON.stringify(voices.find((v) => v.label === label)?.intervals ?? []) === JSON.stringify(intervals);
}

/** A queued transcript's text, only when its bytes are still the ones with `sha256`; null otherwise. */
async function verifiedText(folder: string, name: string, sha256: string): Promise<string | null> {
  const bytes = await fsp.readFile(await fileInside(folder, name)).catch(() => null);
  return bytes && createHash('sha256').update(bytes).digest('hex') === sha256 ? bytes.toString('utf-8') : null;
}

/** The original of one recording in the reviewed version, by its name as queued. */
function originalOf(version: FolderVersion | undefined, recording: string): OriginalSpeakers | undefined {
  return version?.made_from === 'review' ? version.originals?.find((o) => o.source.name === recording) : undefined;
}

/** A speaker of a source as confirmed now: its stretches, its name, the audio. */
interface Resolved {
  names: SpeakerName[];
  voices: { label: string; intervals: [number, number][]; seconds: number }[];
  audio: { path: string; sha256: string; name: string };
  /**
   * Re-reads the source: true while `label` is still named `ref` on the same transcript and audio, and its clean
   * stretches (with the moved lines as they are now) are still `intervals`, the ones the voice was read from.
   */
  confirms: (label: string, ref: string, intervals: readonly [number, number][]) => Promise<boolean>;
  /** The same speech recorded another way: a reviewed original's recording as it was queued (see cleanupScope). */
  alias?: Omit<SampleSource, 'label'>;
}

/** A remembered voice as Settings and the stakeholder pages show it: never its samples. */
export interface PrintView {
  ref: string;
  name: string;
  /** The person is still a stakeholder (or `me`). A print whose person is gone is never used, only listed to forget. */
  stakeholder: boolean;
  damaged: boolean;
  /** Made with another speaker model: not used until the voice is remembered again. */
  stale_model: boolean;
  /** Given under an older wording of the consent. */
  old_consent: boolean;
  /** Enough clean speech to suggest the name. */
  ready: boolean;
  seconds: number;
  samples: number;
  meetings: number;
  consent: { version: number; person: string; recorded_by: string; at: string } | null;
  updated_at: string | null;
}

/** One sample of a voice, as the stakeholder page lists it: where it came from, never the voice itself. */
export interface SampleView {
  key: string;
  meeting: string;
  /** The meeting's title, when it is still here; null for a meeting that is gone (the sample stays until removed). */
  title: string | null;
  meeting_date: string | null;
  kind: 'queue' | 'folder';
  version: string | null;
  label: string;
  seconds: number;
  at: string;
}

/** One person's voice for their page: how it stands, the consent, and each sample. */
export interface VoiceDetail {
  enabled: boolean;
  voice: PrintView | null;
  samples: SampleView[];
  /** The consent wording, `{person}` for the name, and its version now. */
  consent_text: string;
  consent_version: number;
  min_seconds: number;
}

export interface VoiceprintsView {
  /** Recognize known voices is on, and the speaker model is here. */
  enabled: boolean;
  /** Recognize known voices itself, and what it needs first: Tell speakers apart and the speaker model. */
  setting: boolean;
  speakers: boolean;
  speaker_model: boolean;
  /** The folder the voices are kept in (all workspaces), shown folded away in Settings > Voices. */
  folder: string;
  consent_version: number;
  /** The wording asked for a person's consent; `{person}` stands for their name. */
  consent_text: string;
  min_seconds: number;
  prints: PrintView[];
  moved: MovedBinding[];
}

/**
 * A person named in recent meetings whose voice can be learned there: "Voices to learn". One per person, from their
 * newest such recording. `source` is exactly what the naming panel of that transcript sends; the files are for its
 * Listen (the recording) and first words (the transcript), as the meeting page reads them.
 */
export interface VoiceToLearn {
  ref: string;
  name: string;
  meeting: string;
  title: string;
  meeting_date: string;
  source: VoiceSourceRef;
  label: string;
  /** Clean speech of the speaker in this recording, in seconds. */
  seconds: number;
  /** The recording, as `GET /api/meetings/:id/audio/:file` plays it. */
  audio_file: string;
  /** A queued recording's transcript file (`GET /api/meeting-queue/:id/transcripts/:file`); null for a kept meeting, read through its recording. */
  transcript_file: string | null;
  /** How many other meetings the person's voice could be learned from too. */
  others: number;
  /**
   * Their voice is remembered already, with too little speech to suggest their name: this recording adds to it (no
   * consent asked again; the one they gave stands). False: a first voice, which asks for their consent.
   */
  adding: boolean;
  /** For an addition: seconds of clean speech the voice still needs before their name is suggested. */
  seconds_needed: number | null;
  /**
   * Their voice was remembered with an earlier speaker model, so it is not used: remembering it again from this
   * recording replaces it with the current model and keeps the consent they gave (none is asked again).
   */
  again: boolean;
}

export interface VoicesToLearnView {
  /** Recognize known voices is on (and its model is here). Off: no items. */
  enabled: boolean;
  items: VoiceToLearn[];
  /**
   * Voices remembered with an earlier speaker model that no recent meeting can teach again (no kept recording where
   * the person is named): they are remembered again from the next meeting where they are named.
   */
  remember_again: { ref: string; name: string }[];
}

/** One recording a person's voice could be learned from, newest meeting first (`VoiceprintService.learnable`). */
type Learnable = Omit<VoiceToLearn, 'others' | 'adding' | 'seconds_needed' | 'again'>;

/** At most this many people are listed, those with the newest meetings first. */
export const VOICES_TO_LEARN_MAX = 20;

/** A pass of `relearnStale` is running in this process. */
let relearning = false;

/** Why a voice cannot be remembered yet: fixed text, which the dashboard shows in the interface language (server.*). */
export const VOICES_OFF = {
  model: 'Download the speaker model under Tell speakers apart in Settings > Transcription, then turn on Recognize known voices in Settings > Voices.',
  speakers: 'Turn on Tell speakers apart in Settings > Transcription, then Recognize known voices in Settings > Voices.',
  switch: 'Turn on Recognize known voices in Settings > Voices first.',
} as const;

type HeldList = () => Promise<Pick<HistoryMeeting, 'id' | 'title' | 'meeting_date' | 'linkable' | 'deleted'>[]>;

export class VoiceprintService {
  constructor(
    private readonly store = new VoiceprintStore(),
    private readonly engine = new TranscriptionEngine(),
    private readonly models = new TranscriptionModelService(),
    private readonly queue = new MeetingDigestService(),
    private readonly stakeholders = new StakeholderService(),
    private readonly workspace: () => string = () => new WorkspaceService().getWorkspacePath(),
    private readonly held: HeldList = () => new MeetingHistoryService().list(),
    private readonly updates = new ContextUpdateService(),
  ) {}

  /** The setting is on and the speaker model is downloaded. */
  async enabled(): Promise<boolean> {
    return (await this.whyOff()) === null;
  }

  /**
   * What is missing before a voice can be remembered, in the order it has to be done, or null when nothing is. The
   * speaker model and Tell speakers apart are in Settings > Transcription; the switch itself in Settings > Voices.
   */
  private async whyOff(): Promise<string | null> {
    const settings = await this.models.readSettings();
    if (!await this.models.installedPath(SPEAKER_MODEL.id).catch(() => null)) return VOICES_OFF.model;
    if (settings.speakers !== true) return VOICES_OFF.speakers;
    return settings.recognize_voices === true ? null : VOICES_OFF.switch;
  }

  private async people(): Promise<Map<string, string>> {
    // Read only: a workspace without a people folder has no stakeholders, and listing them would make the folder.
    if (!await fsp.stat(path.join(this.workspace(), 'stakeholders', 'people')).then((st) => st.isDirectory(), () => false)) return new Map();
    const list = await this.stakeholders.listStakeholders('people').catch(() => []);
    return new Map(list.map((p) => [p.id, p.name] as const));
  }

  async view(): Promise<VoiceprintsView> {
    const settings = await this.models.readSettings();
    const model = Boolean(await this.models.installedPath(SPEAKER_MODEL.id).catch(() => null));
    const ws = this.workspace();
    const people = await this.people();
    const prints = (await this.store.list(ws)).map((p): PrintView => {
      const stakeholder = p.ref === 'me' || people.has(p.ref);
      if ('damaged' in p) {
        return { ref: p.ref, name: p.ref === 'me' ? 'You' : people.get(p.ref) ?? p.ref, stakeholder, damaged: true, stale_model: false, old_consent: false, ready: false, seconds: 0, samples: 0, meetings: 0, consent: null, updated_at: null };
      }
      const voice = printVoice(p);
      const stale = p.model.sha256 !== VOICE_MODEL.sha256;
      return {
        ref: p.ref, name: p.ref === 'me' ? 'You' : people.get(p.ref) ?? p.name, stakeholder, damaged: false, stale_model: stale,
        old_consent: p.consent.version < CONSENT_VERSION, ready: !stale && voice.seconds >= MATCH_RULES.printSeconds,
        seconds: voice.seconds, samples: p.samples.length, meetings: new Set(p.samples.map((s) => `${s.source.kind}/${s.source.meeting}`)).size,
        consent: p.consent, updated_at: p.updated_at,
      };
    });
    return {
      enabled: settings.recognize_voices === true && settings.speakers === true && model, setting: settings.recognize_voices === true, speakers: settings.speakers === true, speaker_model: model, folder: this.store.folder(),
      consent_version: CONSENT_VERSION, consent_text: consentText('{person}'), min_seconds: MATCH_RULES.printSeconds,
      prints, moved: await this.store.moved(ws),
    };
  }

  /** One person's voice, for their page. Samples are listed newest first, with the meeting they came from. */
  async detail(ref: string): Promise<VoiceDetail> {
    if (!VOICE_REF.test(ref)) throw httpError(400, 'Invalid person: a stakeholder id like STK-0001, or me');
    const view = await this.view();
    const voice = view.prints.find((p) => p.ref === ref) ?? null;
    const print = voice && !voice.damaged ? await this.store.read(this.workspace(), ref) : null;
    const meetings = new Map<string, { title: string; meeting_date: string }>();
    if (print?.samples.length) {
      for (const m of (await this.queue.readQueue().catch(() => ({ meetings: [] as QueuedMeeting[] }))).meetings) meetings.set(m.id, { title: m.title, meeting_date: m.meeting_date });
      for (const m of await new MeetingHistoryService().list({ files: false }).catch(() => [])) if (m.linkable) meetings.set(m.id, { title: m.title, meeting_date: m.meeting_date });
    }
    const samples = (print?.samples ?? []).map((s): SampleView => ({
      key: sampleKey(s.source), meeting: s.source.meeting, title: meetings.get(s.source.meeting)?.title ?? null, meeting_date: meetings.get(s.source.meeting)?.meeting_date ?? null,
      kind: s.source.kind, version: s.source.version ?? null, label: s.source.label, seconds: Math.round(s.seconds * 10) / 10, at: s.at,
    })).reverse();
    return { enabled: view.enabled, voice, samples, consent_text: view.consent_text, consent_version: view.consent_version, min_seconds: view.min_seconds };
  }

  /**
   * Voices to learn: people named with a stakeholder (or `me`) on transcripts whose voice could be learned there now.
   * Each pair is one the naming panel accepts Remember voice for: the source can still be named (a queued meeting no
   * digest holds, a kept meeting not deleted, the transcript its page shows, both present), its recording is still
   * here, and the speaker has clean speech of their own. A person qualifies with no remembered voice yet (a first
   * voice, with consent), or with one too short to suggest their name (an addition), for a recording none of their
   * samples came from (same meeting, same audio). A ready voice learns from each later naming by itself.
   * Read only: never reads a recording, never makes a folder. One item per person, newest meeting first, at most
   * VOICES_TO_LEARN_MAX, with how many other meetings could teach the same voice.
   */
  async toLearn(): Promise<VoicesToLearnView> {
    const found = await this.learnable();
    if (!found) return { enabled: false, items: [], remember_again: [] };
    const { byPerson, status, stale } = found;
    const items = [...byPerson.values()].slice(0, VOICES_TO_LEARN_MAX).map((sources): VoiceToLearn => {
      const item = sources[0]!;
      const s = status.get(item.ref);
      return { ...item, others: new Set(sources.map((x) => x.meeting)).size - 1, adding: Boolean(s?.adding), seconds_needed: s?.adding ? s.needed : null, again: Boolean(s?.again) };
    });
    const remember_again = stale.filter((p) => !byPerson.has(p.ref));
    return { enabled: true, items, remember_again };
  }

  /**
   * Everything `toLearn` lists, unshortened: per person, every recording their voice could be learned from, newest
   * meeting first; how each person's voice stands; and the voices of an earlier speaker model. Null while Recognize
   * known voices is off.
   */
  private async learnable(): Promise<{
    byPerson: Map<string, Learnable[]>;
    status: Map<string, { adding: boolean; needed: number | null; again: boolean }>;
    stale: { ref: string; name: string }[];
  } | null> {
    if (!await this.enabled().catch(() => false)) return null;
    const ws = this.workspace();
    const people = await this.people();
    const prints = await this.store.list(ws).catch(() => []);
    // Who can be learned: a first voice, an addition to one too short, or again for a voice of an earlier speaker
    // model (its samples mean nothing to the current one). Never a damaged print or a ready one.
    const status = new Map<string, { adding: boolean; needed: number | null; again: boolean }>();
    const learned = new Set<string>();
    const stale: { ref: string; name: string }[] = [];
    for (const p of prints) {
      if ('damaged' in p) { status.set(p.ref, { adding: false, needed: null, again: false }); continue; }
      if (p.model.sha256 !== VOICE_MODEL.sha256) {
        // A former stakeholder's voice is never used, whatever its model: nothing to learn again.
        if (p.ref !== 'me' && !people.has(p.ref)) { status.set(p.ref, { adding: false, needed: null, again: false }); continue; }
        status.set(p.ref, { adding: false, needed: null, again: true });
        stale.push({ ref: p.ref, name: p.ref === 'me' ? 'You' : people.get(p.ref)! });
        continue;
      }
      const seconds = printVoice(p).seconds;
      status.set(p.ref, seconds < MATCH_RULES.printSeconds ? { adding: true, needed: Math.round((MATCH_RULES.printSeconds - seconds) * 10) / 10, again: false } : { adding: false, needed: null, again: false });
      for (const s of p.samples) learned.add(`${p.ref}|${s.source.meeting}|${s.source.audio_sha256}`);
    }
    const eligible = (ref: string | undefined): ref is string => {
      if (!ref || !VOICE_REF.test(ref) || (ref !== 'me' && !people.has(ref))) return false;
      const s = status.get(ref);
      return !s || s.adding || s.again;
    };
    type Candidate = Pick<VoiceToLearn, 'source' | 'audio_file' | 'transcript_file'> & { names: readonly SpeakerName[]; voices: Resolved['voices']; audio_sha256: string };
    type Meeting = { id: string; title: string; meeting_date: string; candidates: () => Promise<Candidate[]> };
    const meetings: Meeting[] = [];
    const exists = (dir: string, name: string) => fileInside(dir, name).then(() => true, () => false);

    // A digest being made holds its meetings: none of them can be named (a batch that cannot be read holds them all).
    const reserved = await this.queue.reserved().then((ids) => new Set(ids), () => null);
    for (const m of (await this.queue.readQueue().catch(() => ({ meetings: [] as QueuedMeeting[] }))).meetings) {
      if (!reserved || reserved.has(m.id)) continue;
      meetings.push({
        id: m.id, title: m.title, meeting_date: m.meeting_date,
        candidates: async () => {
          const dir = await this.queue.meetingFolder(m.id).catch(() => null);
          if (!dir) return [];
          const out: Candidate[] = [];
          for (const f of m.files) {
            const r = f.recording;
            if (!r?.transcript || !r.transcript_sha256 || (r.status !== 'done' && r.status !== 'partial') || m.live?.name === f.name) continue;
            const names = namesFor(r);
            if (!names.some((n) => eligible(n.ref)) || !await exists(dir, f.name)) continue;
            // The transcript named is the one on disk (a small text, never the recording): the row's first words and
            // Listen come from it.
            const text = await fileInside(dir, r.transcript).then((file) => hashFile(file), () => null);
            if (text?.sha256 !== r.transcript_sha256) continue;
            out.push({ source: { kind: 'queue' as const, meeting: m.id, file: f.name, transcript_sha256: r.transcript_sha256 }, audio_file: f.name, transcript_file: r.transcript, names, voices: voicesFor(r), audio_sha256: f.sha256 });
          }
          return out;
        },
      });
    }
    const queued = new Set(meetings.map((m) => m.id));
    for (const h of await this.held().catch(() => [])) {
      if (!h.linkable || h.deleted || queued.has(h.id)) continue;
      meetings.push({
        id: h.id, title: h.title, meeting_date: h.meeting_date,
        candidates: async () => {
          const folder = await readFolder(ws, h.id).catch(() => null);
          if (folder?.state !== 'ok') return [];
          const kept = (f: { name: string; sha256: string } | null | undefined) => (f ? folder.manifest.audio.find((a) => a.name === f.name && a.sha256 === f.sha256) : undefined);
          const out: Candidate[] = [];
          const current = folder.version;
          // The current Transcribe again version names its own speakers, as the meeting page shows them.
          const audio = kept(current.from);
          if (current.speakers && audio && (current.speakers.names ?? []).some((n) => eligible(n.ref)) && await exists(folder.audioDir, audio.name)) {
            out.push({ source: { kind: 'folder' as const, meeting: h.id, version: current.id, transcript_sha256: current.speakers.transcript_sha256 }, audio_file: audio.name, transcript_file: null, names: current.speakers.names ?? [], voices: current.speakers.voices, audio_sha256: audio.sha256 });
          }
          // Each recording's original transcript, while the page shows that very transcript (it is in the current version).
          const v1 = folder.manifest.versions.find((v) => v.made_from === 'review');
          for (const o of v1?.originals ?? []) {
            const from = kept(o.from);
            if (!from || from.sha256 !== o.source.sha256 || !current.files.some((f) => f.name === o.transcript && f.sha256 === o.transcript_sha256)) continue;
            if (current.speakers && current.from?.name === from.name) continue;
            if (!o.voices.some((v) => v.intervals.length) || !(o.names ?? []).some((n) => eligible(n.ref)) || !await exists(folder.audioDir, from.name)) continue;
            // Only labels of the transcript itself, as Remember reads them.
            const text = await readVersionFile(ws, h.id, v1!.id, o.transcript).catch(() => null);
            if (text === null) continue;
            // Lines moved to another speaker count as Remember reads them: a new speaker's label, the old one's time cut.
            const moves = o.moves ?? [];
            const labels = labelsWithMoves(text, moves);
            out.push({
              source: { kind: 'folder' as const, meeting: h.id, version: v1!.id, recording: o.source.name, transcript_sha256: o.transcript_sha256 }, audio_file: from.name, transcript_file: null,
              names: (o.names ?? []).filter((n) => labels.has(n.label)), voices: voicesWithMoves(o.voices.filter((v) => labels.has(v.label)), text, moves), audio_sha256: from.sha256,
            });
          }
          return out;
        },
      });
    }

    // Every meeting, so each person's count is whole and no one person's many recordings crowd the others out.
    meetings.sort((a, b) => b.meeting_date.localeCompare(a.meeting_date) || b.id.localeCompare(a.id));
    const byPerson = new Map<string, Learnable[]>();
    for (const m of meetings) {
      for (const c of await m.candidates().catch(() => [])) {
        for (const n of c.names) {
          const ref = n.ref;
          if (!eligible(ref) || learned.has(`${ref}|${m.id}|${c.audio_sha256}`)) continue;
          const voice = c.voices.find((v) => v.label === n.label);
          if (!voice?.intervals.length) continue;
          const list = byPerson.get(ref) ?? [];
          list.push({
            ref, name: ref === 'me' ? 'You' : people.get(ref)!, meeting: m.id, title: m.title, meeting_date: m.meeting_date,
            source: c.source, label: n.label, seconds: Math.round(voice.seconds * 10) / 10, audio_file: c.audio_file, transcript_file: c.transcript_file,
          });
          byPerson.set(ref, list);
        }
      }
    }
    return { byPerson, status, stale };
  }

  /**
   * After the speaker model changed: remembers again, by itself, each voice of an earlier model from the recordings
   * still kept where the user named that person (newest first), until the voice is ready to suggest their name. The
   * person consented already and every sample is a naming the user confirmed, read through `remember` with all its
   * checks; nothing is asked and no new person is learned. A voice no kept recording can teach stays listed under
   * Voices to learn. One pass at a time; never throws. Returns how many voices were remembered again.
   */
  async relearnStale(): Promise<number> {
    if (relearning) return 0;
    relearning = true;
    try {
      // Most passes have nothing to do (every voice is the current model's): decided from the prints alone, before
      // `learnable` reads the queue and every kept meeting.
      const prints = await this.store.list(this.workspace()).catch(() => []);
      if (!prints.some((p) => !('damaged' in p) && p.model.sha256 !== VOICE_MODEL.sha256)) return 0;
      const found = await this.learnable().catch(() => null);
      if (!found?.stale.length) return 0;
      let done = 0;
      for (const { ref } of found.stale) {
        for (const item of found.byPerson.get(ref) ?? []) {
          const now = await this.store.read(this.workspace(), ref).catch(() => null);
          // Forgotten meanwhile (never brought back), or ready: stop for this person.
          if (!now) break;
          if (now.model.sha256 === VOICE_MODEL.sha256 && printVoice(now).seconds >= MATCH_RULES.printSeconds) break;
          try {
            await this.remember({ source: item.source, label: item.label });
          } catch (err) {
            console.error(`[voiceprints] Remembering a voice again: ${(err as Error).message}`);
            continue;
          }
          if (now.model.sha256 !== VOICE_MODEL.sha256) done++;
        }
      }
      return done;
    } finally {
      relearning = false;
    }
  }

  /** Removes one sample of a person's voice; the last one forgets the voice. */
  async removeSample(ref: string, key: string): Promise<{ left: boolean }> {
    const result = await this.store.removeSample(this.workspace(), ref, key);
    voiceprintEvents.emit('change');
    return result;
  }

  /**
   * The voices that may be suggested: same model, readable, and still a stakeholder. Reconciled here, before every
   * comparison, because a stakeholder can be deleted by editing files, without the delete hook.
   */
  async known(): Promise<KnownVoice[]> {
    const people = await this.people();
    return (await this.store.list(this.workspace())).flatMap((p) => {
      if ('damaged' in p || p.model.sha256 !== VOICE_MODEL.sha256 || (p.ref !== 'me' && !people.has(p.ref))) return [];
      const v = printVoice(p);
      return v.centroid ? [{ ref: p.ref, centroid: v.centroid, seconds: v.seconds }] : [];
    });
  }

  /**
   * Suggestions for the voices of a new transcript. `expected`: the people the meeting expected (your own voice always
   * is). Never throws: without suggestions the transcript is the same.
   */
  async suggest(voices: readonly RecordingVoice[], expected: readonly string[]): Promise<{ model_sha256: string; items: { label: string; ref: string; score: number }[] } | undefined> {
    try {
      const heard = voices.flatMap((v) => (v.centroid ? [{ label: v.label, centroid: v.centroid, seconds: v.seconds, ...(v.samples ? { samples: v.samples } : {}) }] : []));
      if (!heard.length) return undefined;
      const known = await this.known();
      if (!known.length) return undefined;
      const items = suggestSpeakers(heard, known, new Set([...expected, 'me']));
      return { model_sha256: VOICE_MODEL.sha256, items };
    } catch (err) {
      console.error(`[voiceprints] Suggestions: ${(err as Error).message}`);
      return undefined;
    }
  }

  /**
   * Who a kept meeting expected, for a Transcribe again: the people of its current record (attendees and speakers) and
   * anyone named in one of its versions (for an older reviewed version without stored names, those its update recorded,
   * as the meeting page shows them). The current record is a finished, confirmed correction's once one counts (as
   * the meeting page shows it); a correction still open changes nothing. Empty when that cannot be read: then only a
   * very high score suggests anyone.
   */
  async expectedForFolder(meetingId: string): Promise<string[]> {
    try {
      const folder = await readFolder(this.workspace(), meetingId);
      if (folder.state !== 'ok') return [];
      const refs = new Set<string>(folder.manifest.versions.flatMap((v) => [...v.speakers?.names ?? [], ...(v.originals ?? []).flatMap((o) => o.names ?? [])].map((n) => n.ref).filter((r): r is string => Boolean(r))));
      const { update, held, record } = await this.folderRecord(folder.manifest.update_id, meetingId);
      // The reviewed version's names as the meeting page shows them: stored ones, and for an older version without
      // them, the names its update recorded for that very transcript (checked by hash and speaker labels).
      if (update && held) {
        for (const o of await originalsView(this.workspace(), folder, update, held).catch(() => [])) for (const n of o.names) if (n.ref) refs.add(n.ref);
      }
      for (const p of record?.attendees ?? []) if (p.ref) refs.add(p.ref);
      for (const s of record?.speakers ?? []) if (s.person?.ref) refs.add(s.person.ref);
      return [...refs];
    } catch {
      return [];
    }
  }

  /** Who the record of a kept meeting lists as attendees, for how many speakers a Transcribe again expects. Empty when unknown. */
  async attendeesForFolder(meetingId: string): Promise<{ ref: string | null; name: string }[]> {
    try {
      const folder = await readFolder(this.workspace(), meetingId);
      if (folder.state !== 'ok') return [];
      return (await this.folderRecord(folder.manifest.update_id, meetingId)).record?.attendees ?? [];
    } catch {
      return [];
    }
  }

  /**
   * A kept meeting's update, the meeting it holds, and its current record: a finished, confirmed correction's once one
   * counts (as the meeting page shows it); a correction still open changes nothing.
   */
  private async folderRecord(updateId: string, meetingId: string) {
    const all = await new ContextUpdateService().list();
    const update = all.find((u) => u.id === updateId);
    const held = update ? heldMeetings(update).find((m) => m.id === meetingId) : undefined;
    const original = held?.record ?? null;
    const chain = update && original ? correctionChain(meetingId, { update_id: update.id, record_id: original.id }, all) : null;
    const record = chain?.head && chain.head.update_id !== update!.id ? chain.head_record : original;
    return { update, held, record };
  }

  /** The stretches to keep for a transcript: times only, rounded, as the recording stores them. */
  static stretches(voices: readonly RecordingVoice[]): { label: string; intervals: [number, number][]; seconds: number }[] {
    return voices.map((v) => ({ label: v.label, intervals: v.intervals.map((i): [number, number] => [i.start, i.end]), seconds: v.seconds }));
  }

  private async resolve(source: VoiceSourceRef): Promise<Resolved> {
    const ws = this.workspace();
    if (source.kind === 'review') {
      // Read again each time: the update may be done, the transcript or its audio changed, a name given meanwhile.
      const read = async () => readReviewRecording(ws, await this.updates.current(source.update), source.meeting, source.recording, source.transcript_sha256);
      const found = await read();
      if (!found.audio) throw httpError(409, 'This meeting\'s recording is not kept in its update, so its voices cannot be remembered; its speakers can still be named');
      const audio = found.audio;
      return {
        names: found.names, voices: found.voices, audio: { path: audio.path, sha256: audio.sha256, name: audio.name },
        confirms: async (label, ref) => {
          // A refusal (the review is done, the transcript changed, the meeting deleted) says so as it is: the page must
          // be reloaded, which "the name changed" would not tell. Only an unexpected error counts as not confirmed.
          const now = await read().catch((err: Error & { statusCode?: number }) => {
            if (err.statusCode === 409 || err.statusCode === 410) throw err;
            return null;
          });
          return Boolean(now?.audio && now.audio.name === audio.name && now.audio.sha256 === audio.sha256 && now.names.some((n) => n.label === label && n.ref === ref));
        },
      };
    }
    if (source.kind === 'queue') {
      const folder = await this.queue.meetingFolder(source.meeting);
      const read = async () => {
        // A digest being made holds the meeting: its names are read-only, so nothing is learned from them meanwhile.
        if ((await this.queue.reserved().catch(() => [source.meeting])).includes(source.meeting)) return null;
        const meeting: QueuedMeeting = await this.queue.loadMeeting(source.meeting);
        const entry = meeting.files.find((f) => f.name === source.file && f.recording);
        const r: RecordingState | undefined = entry?.recording;
        if (!entry || !r || r.transcript_sha256 !== source.transcript_sha256) return null;
        // Lines moved to another speaker: their time is no clean speech of the label they left. Read from the very
        // bytes the moves are bound to: a transcript edited on disk would let a moved line's time back in.
        const moves = movesFor(r);
        if (!moves.length) return { entry, r, voices: voicesFor(r) };
        const text = r.transcript ? await verifiedText(folder, r.transcript, r.transcript_sha256) : null;
        return text === null ? null : { entry, r, voices: voicesWithMoves(voicesFor(r), text, moves) };
      };
      if ((await this.queue.reserved().catch(() => [source.meeting])).includes(source.meeting)) throw httpError(409, 'A digest is being made from this meeting; try again in a moment');
      const found = await read();
      if (!found) throw httpError(409, 'The transcript changed meanwhile; look again');
      const audio = await fileInside(folder, found.entry.name);
      return {
        names: namesFor(found.r), voices: found.voices, audio: { path: audio, sha256: found.entry.sha256, name: found.entry.name },
        confirms: async (label, ref, intervals) => {
          const now = await read().catch(() => null);
          return Boolean(now && now.entry.sha256 === found.entry.sha256 && namesFor(now.r).some((n) => n.label === label && n.ref === ref) && sameIntervals(now.voices, label, intervals));
        },
      };
    }
    const read = async () => {
      const folder = await readFolder(ws, source.meeting);
      if (folder.state !== 'ok') return null;
      const version: FolderVersion | undefined = folder.manifest.versions.find((v) => v.id === source.version);
      const kept = (f: { name: string; sha256: string } | null | undefined) => (f ? folder.manifest.audio.find((a) => a.name === f.name && a.sha256 === f.sha256) : undefined);
      if (source.recording !== undefined) {
        // One recording's original transcript in the reviewed version: chosen by the recording, never by a label or hash.
        const original = originalOf(version, source.recording);
        const audio = kept(original?.from);
        if (!version || !original || original.transcript_sha256 !== source.transcript_sha256 || !audio || audio.sha256 !== original.source.sha256) return null;
        // The transcript itself, as the version lists it: a text edited or removed on disk is not the one named.
        const text = await readVersionFile(ws, source.meeting, version.id, original.transcript).catch(() => null);
        if (text === null) return null;
        const moves = original.moves ?? [];
        const labels = labelsWithMoves(text, moves);
        return {
          folder, names: (original.names ?? []).filter((n) => labels.has(n.label)), voices: voicesWithMoves(original.voices.filter((v) => labels.has(v.label)), text, moves), audio,
          alias: { kind: 'queue' as const, meeting: source.meeting, file: original.source.name, audio_sha256: original.source.sha256, transcript_sha256: original.transcript_sha256 },
        };
      }
      const audio = kept(version?.from);
      if (!version?.speakers || version.speakers.transcript_sha256 !== source.transcript_sha256 || !audio) return null;
      const moves = version.speakers.moves ?? [];
      const text = moves.length ? await readVersionFile(ws, source.meeting, version.id, version.speakers.transcript).catch(() => null) : null;
      if (moves.length && text === null) return null;
      return { folder, names: version.speakers.names ?? [], voices: text === null ? version.speakers.voices : voicesWithMoves(version.speakers.voices, text, moves), audio, alias: undefined };
    };
    const found = await read();
    if (!found) throw httpError(409, 'The transcript or its recording changed meanwhile, or the recording is not kept; look again');
    const audio = await fileInside(found.folder.audioDir, found.audio.name);
    return {
      names: found.names, voices: found.voices, audio: { path: audio, sha256: found.audio.sha256, name: found.audio.name },
      ...(found.alias ? { alias: found.alias } : {}),
      confirms: async (label, ref, intervals) => {
        const now = await read().catch(() => null);
        return Boolean(now && now.audio.sha256 === found.audio.sha256 && now.names.some((n) => n.label === label && n.ref === ref) && sameIntervals(now.voices, label, intervals));
      },
    };
  }

  /**
   * What a cleanup after naming may act on, as the source stands now: its names, and which samples are exactly this
   * source's speech (the same recording, by name and audio hash, and the same transcript). For a reviewed original, a
   * sample taken from the same recording while it waited in the queue counts too. Null (nothing is taken back) when it
   * cannot be established: the source cannot be read, or its transcript is no longer the one the callback was for.
   */
  private async cleanupScope(source: VoiceSourceRef): Promise<{ names: readonly SpeakerName[]; same: (s: SampleSource) => boolean } | null> {
    const sha = source.transcript_sha256;
    if (source.kind === 'review') {
      const found = await readReviewRecording(this.workspace(), await this.updates.current(source.update), source.meeting, source.recording, sha).catch(() => null);
      if (!found) return null;
      const r = found.recording;
      // A sample of this recording is stored as the recording as queued (see sampleSource): the same speech either way.
      return { names: found.names, same: (s) => s.kind === 'queue' && s.meeting === source.meeting && s.file === r.source && s.audio_sha256 === r.source_sha256 && s.transcript_sha256 === sha };
    }
    if (source.kind === 'queue') {
      const meeting = await this.queue.loadMeeting(source.meeting).catch(() => null);
      const entry = meeting?.files.find((f) => f.name === source.file);
      if (!entry?.recording || entry.recording.transcript_sha256 !== sha) return null;
      return {
        names: namesFor(entry.recording),
        same: (s) => s.kind === 'queue' && s.meeting === source.meeting && s.file === source.file && s.audio_sha256 === entry.sha256 && s.transcript_sha256 === sha,
      };
    }
    const folder = await readFolder(this.workspace(), source.meeting).catch(() => null);
    if (folder?.state !== 'ok') return null;
    const version = folder.manifest.versions.find((v) => v.id === source.version);
    const inVersion = (s: SampleSource) => s.kind === 'folder' && s.meeting === source.meeting && s.version === source.version && s.transcript_sha256 === sha;
    if (source.recording === undefined) {
      if (!version?.speakers || version.speakers.transcript_sha256 !== sha) return null;
      const from = version.from;
      return { names: version.speakers.names ?? [], same: (s) => inVersion(s) && (!from || (s.file === from.name && s.audio_sha256 === from.sha256)) };
    }
    const original = originalOf(version, source.recording);
    if (!original || original.transcript_sha256 !== sha) return null;
    // A folder sample only of this recording's own kept audio, by name and bytes: a recording without kept audio has
    // none, and another recording with the same transcript keeps its samples. Its queue sample by name and bytes too.
    const from = original.from;
    return {
      names: original.names ?? [],
      same: (s) => (inVersion(s) && from !== null && s.file === from.name && s.audio_sha256 === from.sha256)
        || (s.kind === 'queue' && s.meeting === source.meeting && s.file === original.source.name && s.audio_sha256 === original.source.sha256 && s.transcript_sha256 === sha),
    };
  }

  /**
   * Runs `fn` while nothing can name speakers of the source: under the queue's lock, or the meeting folder's. Taking
   * samples back is decided there, from the names as they are then, so a naming that lands meanwhile waits for it.
   */
  private underSourceLock<T>(source: VoiceSourceRef, fn: () => Promise<T>): Promise<T> {
    if (source.kind === 'review') return this.updates.withLock(source.update, fn);
    return source.kind === 'queue' ? this.queue.withQueue(fn) : withFolderLock(this.workspace(), source.meeting, fn);
  }

  /** Where a sample comes from: the recording's file (for a version, the kept recording it was transcribed from). */
  private static sampleSource(source: VoiceSourceRef, audio: Resolved['audio'], label: string): SampleSource {
    // During review: the recording as queued, by its name there and its bytes (the audio in materials/ has the same
    // hash). The same speech as a sample taken in the queue, and as the reviewed original's alias once the folder is
    // written, so naming it again later replaces it rather than counting it twice.
    if (source.kind === 'review') return { kind: 'queue', meeting: source.meeting, file: source.recording, audio_sha256: audio.sha256, transcript_sha256: source.transcript_sha256, label };
    return source.kind === 'queue'
      ? { kind: 'queue', meeting: source.meeting, file: source.file, audio_sha256: audio.sha256, transcript_sha256: source.transcript_sha256, label }
      : { kind: 'folder', meeting: source.meeting, file: audio.name, version: source.version, audio_sha256: audio.sha256, transcript_sha256: source.transcript_sha256, label };
  }

  /** Who recorded a consent: the profile's name, or this computer's account. */
  private async recorder(): Promise<string> {
    const profile = await new ProfileService().getProfile().catch(() => null);
    const account = (() => { try { return os.userInfo().username; } catch { return ''; } })();
    const name = profile?.name && profile.name !== 'Executive' ? profile.name : '';
    return (name ? `${name}${account ? ` (${account})` : ''}` : account || 'the user of this computer').slice(0, 120);
  }

  /**
   * Remembers the voice of a speaker the user named with a stakeholder. The person comes from the confirmed name,
   * never from the request. The first time needs `consent: true`, given for that person. Reads the recording (a
   * format other than WAV is converted again, to a temporary file), then saves under the store's lock only if the
   * name, the transcript and the recording still stand and nothing was forgotten meanwhile.
   */
  async remember(input: unknown): Promise<PrintView> {
    const body = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
    const source = parseVoiceSource(body['source']);
    const ready = await this.prepare(source, typeof body['label'] === 'string' ? body['label'] : '', body);
    const ws = this.workspace();
    // Saved under the source's lock (then the store's, the order every cleanup takes too): a line moved or a name
    // changed meanwhile waits, or, when it came first, is seen by the check of the stretches and refuses the save.
    const print = await this.underSourceLock(source, () => this.store.addSample(ws, {
      ref: ready.ref, name: ready.person, model: VOICE_MODEL, consent: ready.consent, expect: ready.expect, sample: ready.sample,
      ...(ready.aliases ? { aliases: ready.aliases } : {}),
      stillConfirmed: ready.stillCurrent,
    }));
    voiceprintEvents.emit('change');
    return (await this.view()).prints.find((p) => p.ref === print.ref)!;
  }

  /**
   * Reads a speaker's voice from the confirmed recording, without saving it: who it is, the sample, and `stillCurrent`,
   * which says the naming and the stretches it was read from still stand. `body` carries the consent, when asked.
   */
  private async prepare(source: VoiceSourceRef, label: string, body: Record<string, unknown> = {}): Promise<{
    ref: string; person: string; consent: Consent | null; expect: Snapshot; sample: VoiceSample; aliases?: SampleSource[]; stillCurrent: () => Promise<boolean>;
  }> {
    const off = await this.whyOff();
    if (off) throw httpError(409, off);
    const ws = this.workspace();
    const resolved = await this.resolve(source);
    const named = resolved.names.find((n) => n.label === label);
    if (!named?.ref || !VOICE_REF.test(named.ref)) throw httpError(409, `Name ${label || 'the speaker'} with a stakeholder first: only a stakeholder's voice can be remembered`);
    const ref = named.ref;
    // Consent belongs to the person shown in the dialog, not whoever this label names by the time it arrives.
    if (body['consent'] === true && body['consent_ref'] !== ref) {
      throw httpError(409, body['consent_ref'] === undefined ? 'Voice consent must name the person; reopen Remember voice' : 'The speaker\'s name changed; reopen Remember voice and confirm consent for that person');
    }
    const voice = resolved.voices.find((v) => v.label === label);
    if (!voice || !voice.intervals.length) throw httpError(409, `${label} has too little speech of their own (without others talking over them) to remember`);
    const expect = await this.store.snapshot(ws, ref);
    const people = await this.people();
    if (ref !== 'me' && !people.has(ref)) throw httpError(409, `${named.name} is not a stakeholder any more`);
    const person = ref === 'me' ? 'You' : people.get(ref)!;
    const existing = await this.store.read(ws, ref);
    let consent: Consent | null = null;
    if (!existing) {
      if (body['consent'] !== true) throw httpError(400, `Remembering ${person}'s voice needs their consent first`);
      consent = { version: CONSENT_VERSION, person, recorded_by: await this.recorder(), at: new Date().toISOString() };
    }
    const intervals: Interval[] = voice.intervals.map(([start, end]) => ({ start, end }));
    const embeddings = await this.embedRecording(resolved.audio, intervals);
    // Adding to a voice already remembered: only the stretches that sound like that person. A speaker diarization
    // merged with someone else would otherwise mix the other person into the voice.
    const known = existing && existing.model.sha256 === VOICE_MODEL.sha256 ? printVoice(existing).centroid : null;
    const keep = embeddings.map((e) => e !== null && (!known || cosine(e, known) >= MATCH_RULES.sampleScore));
    if (known && !keep.some(Boolean)) throw httpError(409, `${label} does not sound like ${person}'s remembered voice, so nothing was added`);
    const used = intervals.filter((_, i) => keep[i]);
    const mean = centroid(embeddings.filter((e, i): e is number[] => e !== null && keep[i]!));
    if (!mean) throw httpError(409, `${label}'s speech could not be read as a voice`);
    return {
      ref, person, consent, expect,
      sample: { embedding: mean.map((x) => Math.round(x * 1e5) / 1e5), seconds: secondsOf(used), source: VoiceprintService.sampleSource(source, resolved.audio, label), at: new Date().toISOString() },
      ...(resolved.alias ? { aliases: [{ ...resolved.alias, label }] } : {}),
      stillCurrent: () => resolved.confirms(label, ref, voice.intervals),
    };
  }

  /** Embeddings of stretches of a recording, after checking its bytes are still the ones confirmed. */
  private async embedRecording(audio: Resolved['audio'], intervals: Interval[]): Promise<(number[] | null)[]> {
    if ((await hashFile(audio.path).catch(() => null))?.sha256 !== audio.sha256) throw httpError(409, 'The recording changed or is gone, so its voices cannot be remembered');
    if (path.extname(audio.name).toLowerCase() === '.wav') return this.engine.embed(audio.path, intervals);
    // The converted copy the transcription made is gone: convert again, into a private temporary folder.
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'gtd-voice-'));
    try {
      const wav = path.join(dir, 'audio.wav');
      await convertToWav(audio.path, wav, AbortSignal.timeout(30 * 60 * 1000));
      return await this.engine.embed(wav, intervals);
    } finally {
      await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  }

  /**
   * After the user named speakers: a sample added for a label now named someone else (or no one) goes, from every
   * print but the one of the label's current person; and each label named with a person whose voice is already
   * remembered adds a sample (a later confirmation), in the background. Never throws: naming stands either way.
   */
  async afterNaming(source: VoiceSourceRef, labels: readonly string[], names: readonly SpeakerName[]): Promise<void> {
    const ws = this.workspace();
    const changed = new Set(labels);
    let current: readonly SpeakerName[] = names;
    try {
      const dropped = await this.underSourceLock(source, async () => {
        // The names as they are now, read under the lock that every naming takes: a stale callback never undoes a later
        // naming. When they cannot be established, nothing is taken back.
        const scope = await this.cleanupScope(source).catch(() => null);
        if (!scope) return 0;
        current = scope.names;
        const refs = new Map(scope.names.map((n) => [n.label, n.ref] as const));
        // Only samples of this very recording and transcript: another recording's "Speaker 1" is someone else.
        return this.store.dropSamples(ws, (s, printRef) => changed.has(s.label) && scope.same(s) && refs.get(s.label) !== printRef);
      });
      if (dropped) voiceprintEvents.emit('change');
    } catch (err) {
      console.error(`[voiceprints] Dropping samples: ${(err as Error).message}`);
    }
    const now = new Map(current.map((n) => [n.label, n.ref] as const));
    if (!await this.enabled().catch(() => false)) return;
    for (const label of labels) {
      const ref = now.get(label);
      if (!ref || !await this.store.read(ws, ref).catch(() => null)) continue;
      // One at a time, after the response: a recording can take a moment to read.
      await this.remember({ source, label }).catch((err: Error) => console.error(`[voiceprints] Remembering ${label}: ${err.message}`));
    }
  }

  /**
   * After one line moved away from its label (`from`) for the first time: a sample that label gave from this very
   * source while the line still counted for it may hold that line's time. Nothing happens when no such sample exists,
   * or when the label's clean stretches are known and the line's time does not touch them. Otherwise the sample is
   * taken again from what is left, for the person the label is named with now, and replaces exactly the sample it was
   * made from; when that cannot be done (no stretches known, nothing left, another person, recognition off), exactly
   * that sample goes. A sample removed meanwhile is never put back, and a newer one is never removed: only the very
   * samples found at the start are acted on, under the source's lock, and a retake made from stretches that changed
   * meanwhile is made again. Never throws: the move stands either way.
   */
  async afterLineMove(source: VoiceSourceRef, move: { from: string; index: number }): Promise<void> {
    const ws = this.workspace();
    try {
      for (let attempt = 0; attempt < 3; attempt++) {
        const scope = await this.cleanupScope(source).catch(() => null);
        if (!scope) return;
        const held = await this.heldSamples(ws, (x) => x.label === move.from && scope.same(x));
        if (!held.length) return;
        // Coverage unknown (no stretches kept, or a transcript that is not its bytes any more): taken as touched.
        const before = await this.detected(source).catch(() => null);
        const known = Boolean(before?.voices.find((v) => v.label === move.from)?.intervals.length);
        if (before && known && !moveTouchesVoice(before.voices, before.text, move)) return;
        const ref = scope.names.find((n) => n.label === move.from)?.ref;
        const retake = known && ref && held.some((h) => h.ref === ref) && await this.enabled()
          ? await this.prepare(source, move.from).catch(() => null) : null;
        const outcome = await this.underSourceLock(source, async () => {
          if (retake && !await retake.stillCurrent()) return 'again';
          await this.store.swapSamples(ws, held, retake ? { ref: retake.ref, sample: retake.sample, ...(retake.aliases ? { aliases: retake.aliases } : {}) } : null);
          return 'done';
        });
        if (outcome === 'done') { voiceprintEvents.emit('change'); return; }
      }
    } catch (err) {
      console.error(`[voiceprints] Samples after a moved line: ${(err as Error).message}`);
    }
  }

  /** The samples that match, by person, sample and the time it was taken: what a later swap acts on exactly. */
  private async heldSamples(ws: string, match: (s: SampleSource) => boolean): Promise<HeldSample[]> {
    return (await this.store.list(ws)).flatMap((p) => ('damaged' in p ? [] : p.samples.filter((x) => match(x.source)).map((x) => ({ ref: p.ref, key: sampleKey(x.source), at: x.at }))));
  }

  /** A source's transcript text and its clean stretches as speaker detection stored them, before any moved line counts. */
  private async detected(source: VoiceSourceRef): Promise<{ text: string; voices: SpeakerVoices['voices'] } | null> {
    const ws = this.workspace();
    if (source.kind === 'queue') {
      const r = (await this.queue.loadMeeting(source.meeting)).files.find((f) => f.name === source.file)?.recording;
      if (!r?.transcript || r.transcript_sha256 !== source.transcript_sha256) return null;
      // Only the bytes the moves are bound to: an edited transcript leaves the coverage unknown.
      const text = await verifiedText(await this.queue.meetingFolder(source.meeting), r.transcript, source.transcript_sha256);
      return text === null ? null : { text, voices: voicesFor(r) };
    }
    // No line is moved during review (lines moved in the queue already count there): nothing to take again.
    if (source.kind === 'review') return null;
    const folder = await readFolder(ws, source.meeting);
    if (folder.state !== 'ok') return null;
    const version = folder.manifest.versions.find((v) => v.id === source.version);
    if (source.recording !== undefined) {
      const original = originalOf(version, source.recording);
      if (!version || !original || original.transcript_sha256 !== source.transcript_sha256) return null;
      const text = await readVersionFile(ws, source.meeting, version.id, original.transcript);
      return text === null ? null : { text, voices: original.voices };
    }
    if (!version?.speakers || version.speakers.transcript_sha256 !== source.transcript_sha256) return null;
    const text = await readVersionFile(ws, source.meeting, version.id, version.speakers.transcript);
    return text === null ? null : { text, voices: version.speakers.voices };
  }

  async forget(ref: string): Promise<void> {
    await this.store.forget(this.workspace(), ref);
    voiceprintEvents.emit('change');
  }

  async forgetAll(): Promise<number> {
    const n = await this.store.forgetAll(this.workspace());
    voiceprintEvents.emit('change');
    return n;
  }

  async relink(key: unknown): Promise<void> {
    await this.store.relink(this.workspace(), typeof key === 'string' ? key : '');
    voiceprintEvents.emit('change');
  }

  async forgetMoved(key: unknown): Promise<void> {
    await this.store.forgetMoved(this.workspace(), typeof key === 'string' ? key : '');
    voiceprintEvents.emit('change');
  }

  /** A stakeholder was deleted through the dashboard: their voice goes with them. Never blocks the deletion. */
  async stakeholderDeleted(ref: string): Promise<void> {
    if (!/^STK-\d{4}$/.test(ref)) return;
    await this.forget(ref).catch((err: Error) => console.error(`[voiceprints] Forgetting ${ref}: ${err.message}`));
  }

  /** The person a suggestion names, as the stakeholder is called now; refused when the suggestion is stale. */
  async suggestedPerson(ref: string, model: unknown): Promise<{ name: string; ref: string }> {
    if (model !== VOICE_MODEL.sha256) throw httpError(409, 'This suggestion was made with another speaker model; look again');
    // Only while the voice it came from is still remembered, with that model: a page opened before a Forget, or one
    // that could not read the voices, never names someone by a voice that is gone. Naming by hand stays open.
    const kept = (await this.store.list(this.workspace())).some((p) => !('damaged' in p) && p.ref === ref && p.model.sha256 === VOICE_MODEL.sha256);
    if (!kept) throw httpError(409, 'This voice is not remembered any more; name the speaker yourself');
    if (ref === 'me') return { name: 'Me', ref };
    const name = (await this.people()).get(ref);
    if (!name) throw httpError(409, 'The suggested person is not a stakeholder any more');
    return { name, ref };
  }
}
