import * as path from 'path';
import { constants as fsConstants, promises as fsp } from 'fs';
import { randomUUID } from 'crypto';
import type { ContextUpdate } from './contextUpdateService';
import { isMeetingId, isMeetingText, recordedHash, type HeldMeeting } from './meetingLibrary';
import { atomicWrite } from '../utils/atomicWrite';
import { hashFile } from '../utils/fileHash';
import { fileInside, workspaceEntry } from '../utils/files';
import { moveToTrash } from './trash';
import { parseSpeakerNames, parseSpeakerSuggestions, parseSpeakerVoices, transcriptSpeakers, type SpeakerName, type SpeakerSuggestion, type SpeakerVoices } from './speakerData';
import { readHandoff, type Handoff, type HandoffMeeting } from './speakerHandoff';
import { decodeText } from '../utils/transcript';
import { readWavFormat, WavError } from './transcription/wav';

/**
 * A meeting's own folder: where its text lives once its update is done, instead of the update's materials/.
 * `context-updates/` holds material waiting for review; a reviewed meeting is not that any more.
 *
 *   meetings/<meeting id>/meeting.json   which update it belongs to, its versions and the current one
 *   meetings/<meeting id>/v1/            the text as the review saw it: transcripts, readable copies, notes
 *   meetings/<meeting id>/audio/         its recordings, with Keep recordings on: evidence every version comes from
 *
 * The folder is private: git-ignored, never task input unless a task's pinned sources name a file in it, and never
 * part of anything shared. Its file names are the names the update records, so `heldMeetings` and the history's
 * sources stay as they are; only where a file is read from changes. Meetings kept before this folder existed stay in
 * their update's materials/, and every reader asks `meetingFile` for both.
 *
 * Versions follow the same rules as record corrections: a version counts only once it is written whole and listed in
 * meeting.json; nothing switches the current version by itself. This first version is only ever `v1`.
 */

export const MEETINGS_DIR = 'meetings';
const MANIFEST = 'meeting.json';
const FIRST_VERSION = 'v1';
const VERSION_ID = /^v\d{1,4}$/;
const SHA256 = /^[0-9a-f]{64}$/;
/** A folder being written that a crash left behind is removed after this long, never sooner: it may still be in use. */
const STALE_DRAFT_MS = 10 * 60 * 1000;

export interface FolderVersion {
  id: string;
  at: string;
  /**
   * What made it: `review`, the text its update was reviewed with; `transcription`, Transcribe again; `correction`, a
   * finished correction of the meeting that changed words of its transcript.
   */
  made_from: 'review' | 'transcription' | 'correction';
  files: { name: string; sha256: string }[];
  /** A transcription only: the model and language it was made with, and the recording it was made from. */
  model?: string;
  language?: string;
  from?: { name: string; sha256: string };
  /** A correction only: the correction update that changed it, and the version it changed. */
  correction?: string;
  base?: string;
  /**
   * A correction only: the receipt of what was finished (a hash its caller makes of the confirmed record, the base and
   * the changes), so finishing again after a crash finds this version instead of writing another. Absent on older ones.
   */
  receipt?: string;
  /** A transcription only, made with speakers told apart: who speaks in its transcript (see VersionSpeakers). */
  speakers?: VersionSpeakers;
  /** The reviewed version only: the speakers of each recording's original transcript (see OriginalSpeakers). */
  originals?: OriginalSpeakers[];
}

/**
 * The speakers of one recording's original transcript in the reviewed version (`v1`), one entry per recording: the
 * names given in the queue or on the reviewed meeting, and where each speaker speaks alone (times only), carried from
 * the queue through the digest (speakerHandoff.ts). Apart from the confirmed record, which keeps its own names: these
 * are for reading the transcript and remembering voices. Two recordings may both have a "Speaker 1", and may even have
 * the same transcript, so an entry is chosen by its recording as queued (`source.name`), never by a label or a hash.
 * Changed only under the meeting's lock (meetingVersions.ts).
 */
export interface OriginalSpeakers {
  /** The recording as it was queued: its name there (unique in the meeting) and its hash. */
  source: { name: string; sha256: string };
  /** Its audio in this folder's audio/, when it was kept; null otherwise. */
  from: { name: string; sha256: string } | null;
  transcript: string;
  transcript_sha256: string;
  /** Empty when no stretches were kept (the audio left with the queue, or the meeting was reviewed before they were). */
  voices: SpeakerVoices['voices'];
  names?: SpeakerName[];
}

const MAX_ORIGINALS = 20;

/** The originals as stored: each for a transcript the version lists with that hash, each recording once; anything else is left out. */
function parseOriginals(raw: unknown, files: { name: string; sha256: string }[], audio: { name: string; sha256: string }[]): OriginalSpeakers[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  return raw.slice(0, MAX_ORIGINALS).flatMap((entry): OriginalSpeakers[] => {
    const o = (entry && typeof entry === 'object' && !Array.isArray(entry) ? entry : {}) as Record<string, unknown>;
    const source = fileList([o['source']])?.[0];
    const from = o['from'] === null ? null : fileList([o['from']])?.[0];
    if (!source || from === undefined || seen.has(source.name) || typeof o['transcript'] !== 'string' || typeof o['transcript_sha256'] !== 'string') return [];
    if (!files.some((f) => f.name === o['transcript'] && f.sha256 === o['transcript_sha256'])) return [];
    // Audio this folder does not keep (any more), or that is not the recording's own bytes, gives no stretches: the names stay.
    const kept = from !== null && from.sha256 === source.sha256 && audio.some((a) => a.name === from.name && a.sha256 === from.sha256);
    const voices = parseSpeakerVoices({ transcript_sha256: o['transcript_sha256'], voices: o['voices'] ?? [] });
    if (!voices) return [];
    seen.add(source.name);
    const names = parseSpeakerNames(o['names']);
    return [{ source, from, transcript: o['transcript'], transcript_sha256: o['transcript_sha256'], voices: kept ? voices.voices : [], ...(names.length ? { names } : {}) }];
  });
}

/**
 * The speakers of a Transcribe again version's transcript: where each speaks alone (times only), "sounds like"
 * suggestions from remembered voices, and the names the user confirmed for this very transcript. A new transcription
 * numbers speakers anew, so this belongs to the version, never to the meeting. Changed only under the meeting's lock
 * (meetingVersions.ts).
 */
export interface VersionSpeakers {
  transcript: string;
  transcript_sha256: string;
  voices: SpeakerVoices['voices'];
  suggestions?: { model_sha256: string; items: SpeakerSuggestion[] };
  names?: SpeakerName[];
}

/** A version's speakers as stored, only for a transcript the version lists with that hash; anything else is left out. */
function parseVersionSpeakers(raw: unknown, files: { name: string; sha256: string }[]): VersionSpeakers | undefined {
  const o = (raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : null) as Record<string, unknown> | null;
  if (!o || typeof o['transcript'] !== 'string' || typeof o['transcript_sha256'] !== 'string') return undefined;
  if (!files.some((f) => f.name === o['transcript'] && f.sha256 === o['transcript_sha256'])) return undefined;
  const voices = parseSpeakerVoices({ transcript_sha256: o['transcript_sha256'], voices: o['voices'] });
  if (!voices) return undefined;
  const suggestions = o['suggestions'] && typeof o['suggestions'] === 'object'
    ? parseSpeakerSuggestions({ ...(o['suggestions'] as Record<string, unknown>), transcript_sha256: o['transcript_sha256'] }) : undefined;
  const names = parseSpeakerNames(o['names']);
  return {
    transcript: o['transcript'], transcript_sha256: o['transcript_sha256'], voices: voices.voices,
    ...(suggestions ? { suggestions: { model_sha256: suggestions.model_sha256, items: suggestions.items } } : {}),
    ...(names.length ? { names } : {}),
  };
}

/** Transcribe again: one recording of the meeting, waiting, being transcribed, or failed. At most one at a time. */
export interface TranscribeRequest {
  /** The recording, as the folder's audio lists it. */
  file: string;
  /** The transcript it replaces in the new version (the recording's readable copy). */
  transcript: string;
  model: string;
  language: string;
  speakers: boolean;
  status: 'pending' | 'running' | 'failed';
  requested_at: string;
  /** Names this request among others of the meeting: a claim must find the very one it chose. Absent on older ones. */
  request_id?: string;
  generation?: string;
  owner?: { pid: number; token: string };
  started_at?: string;
  error?: string;
}

export interface FolderManifest {
  schema: 1;
  id: string;
  /** The update that holds its record and that its v1 came from. */
  update_id: string;
  current: string;
  versions: FolderVersion[];
  /** Its recordings, kept with Keep recordings on. Not versioned: a new version is new text from the same audio. */
  audio: { name: string; sha256: string }[];
  /** A Transcribe again under way or failed; absent otherwise. */
  transcribe?: TranscribeRequest;
  /** A meeting kept before meeting folders, upgraded later: what was copied into this folder, and what was not. */
  migration?: MigrationReceipt;
}

/**
 * Why a file of a meeting kept before meeting folders was not copied into its folder when the meeting was upgraded:
 * `changed` its bytes differ from what the review recorded; `unverified` no hash was recorded for it, or two that differ;
 * `shared` it belongs to another meeting too; `unsafe` it is a link or not an ordinary file; `no_room` a recording, and
 * the disk had too little free space for a copy of it.
 */
export type UpgradeSkip = 'changed' | 'unverified' | 'shared' | 'unsafe' | 'no_room';
export const UPGRADE_SKIPS: readonly UpgradeSkip[] = ['changed', 'unverified', 'shared', 'unsafe', 'no_room'];

/**
 * The receipt of an upgrade, written in meeting.json with the first version: which meeting of which update, and the
 * files copied from its materials with the hashes they were checked against. The materials are never changed by it.
 */
export interface MigrationReceipt {
  update_id: string;
  meeting: string;
  at: string;
  sources: { name: string; sha256: string }[];
  skipped: { name: string; reason: UpgradeSkip }[];
}

export type FolderState =
  | { state: 'none' }
  | { state: 'damaged'; reason: string }
  | { state: 'ok'; manifest: FolderManifest; dir: string; version: FolderVersion; versionDir: string; audioDir: string };

export function meetingsRoot(ws: string): string {
  return path.join(ws, MEETINGS_DIR);
}

function folderPath(ws: string, id: string): string {
  if (!isMeetingId(id)) throw new Error('Invalid meeting id');
  return path.join(meetingsRoot(ws), id);
}

function parseManifest(raw: string, id: string): FolderManifest | string {
  let data: unknown;
  try { data = JSON.parse(raw); } catch { return 'meeting.json is not valid JSON'; }
  const m = (data && typeof data === 'object' ? data : {}) as Record<string, unknown>;
  if (m['schema'] !== 1) return 'meeting.json has an unknown schema';
  if (m['id'] !== id) return 'meeting.json names another meeting';
  if (typeof m['update_id'] !== 'string' || !/^CU-\d{4}-\d{4}$/.test(m['update_id'])) return 'meeting.json names no update';
  if (!Array.isArray(m['versions'])) return 'meeting.json lists no versions';
  const versions: FolderVersion[] = [];
  for (const entry of m['versions']) {
    const v = (entry && typeof entry === 'object' ? entry : {}) as Record<string, unknown>;
    if (typeof v['id'] !== 'string' || !VERSION_ID.test(v['id']) || typeof v['at'] !== 'string') return 'a version in meeting.json is damaged';
    const files = fileList(v['files']);
    if (!files) return 'a file in meeting.json is damaged';
    if (v['made_from'] === 'transcription') {
      const from = fileList([v['from']]);
      if (!from || typeof v['model'] !== 'string' || typeof v['language'] !== 'string') return 'a version in meeting.json is damaged';
      const speakers = parseVersionSpeakers(v['speakers'], files);
      versions.push({ id: v['id'], at: v['at'], made_from: 'transcription', files, model: v['model'], language: v['language'], from: from[0]!, ...(speakers ? { speakers } : {}) });
    } else if (v['made_from'] === 'correction') {
      if (typeof v['correction'] !== 'string' || !/^CU-\d{4}-\d{4}$/.test(v['correction']) || typeof v['base'] !== 'string' || !VERSION_ID.test(v['base'])) return 'a version in meeting.json is damaged';
      if (v['receipt'] !== undefined && (typeof v['receipt'] !== 'string' || !/^[0-9a-f]{64}$/.test(v['receipt']))) return 'a version in meeting.json is damaged';
      versions.push({ id: v['id'], at: v['at'], made_from: 'correction', files, correction: v['correction'], base: v['base'], ...(typeof v['receipt'] === 'string' ? { receipt: v['receipt'] } : {}) });
    } else versions.push({ id: v['id'], at: v['at'], made_from: 'review', files, ...(v['originals'] !== undefined ? { originals: v['originals'] as OriginalSpeakers[] } : {}) });
  }
  const audio = m['audio'] === undefined ? [] : fileList(m['audio']);
  if (!audio) return 'a recording in meeting.json is damaged';
  // Read once the recordings are known: an original's stretches count only with its audio kept here.
  for (const v of versions) {
    if (v.made_from !== 'review' || v.originals === undefined) continue;
    const originals = parseOriginals(v.originals, v.files, audio);
    if (originals.length) v.originals = originals; else delete v.originals;
  }
  if (new Set(versions.map((v) => v.id)).size !== versions.length) return 'meeting.json lists a version twice';
  if (typeof m['current'] !== 'string' || !versions.some((v) => v.id === m['current'])) return 'meeting.json names no current version it lists';
  const transcribe = parseRequest(m['transcribe'], audio);
  const migration = parseMigration(m['migration']);
  return { schema: 1, id, update_id: m['update_id'], current: m['current'], versions, audio, ...(transcribe ? { transcribe } : {}), ...(migration ? { migration } : {}) };
}

/** A receipt that cannot be read is left out: the folder is then not one an upgrade made, and is never taken for one. */
function parseMigration(raw: unknown): MigrationReceipt | null {
  const o = (raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : null) as Record<string, unknown> | null;
  if (!o || typeof o['update_id'] !== 'string' || !/^CU-\d{4}-\d{4}$/.test(o['update_id']) || !isMeetingId(o['meeting']) || typeof o['at'] !== 'string') return null;
  const sources = fileList(o['sources']);
  if (!sources || !Array.isArray(o['skipped'])) return null;
  const skipped = (o['skipped'] as unknown[]).flatMap((entry) => {
    const e = (entry && typeof entry === 'object' ? entry : {}) as Record<string, unknown>;
    const name = e['name'];
    const reason = UPGRADE_SKIPS.find((r) => r === e['reason']);
    return typeof name === 'string' && name && path.basename(name) === name && reason ? [{ name, reason }] : [];
  });
  return { update_id: o['update_id'], meeting: o['meeting'], at: o['at'], sources, skipped };
}

/** A request that cannot be read is left out: it is only work to do, never the meeting's text. */
function parseRequest(raw: unknown, audio: { name: string }[]): TranscribeRequest | null {
  const o = (raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : null) as Record<string, unknown> | null;
  if (!o) return null;
  const str = (k: string) => (typeof o[k] === 'string' ? o[k] as string : null);
  const file = str('file'); const transcript = str('transcript'); const model = str('model'); const language = str('language'); const at = str('requested_at');
  const status = o['status'];
  if (!file || !audio.some((a) => a.name === file) || !transcript || path.basename(transcript) !== transcript || transcript.startsWith('.') || !isMeetingText(transcript)
    || !model || !language || !at || typeof o['speakers'] !== 'boolean' || (status !== 'pending' && status !== 'running' && status !== 'failed')) return null;
  const owner = o['owner'] && typeof o['owner'] === 'object' ? o['owner'] as Record<string, unknown> : null;
  return {
    file, transcript, model, language, speakers: o['speakers'], status, requested_at: at,
    ...(str('request_id') ? { request_id: str('request_id')! } : {}),
    ...(str('generation') ? { generation: str('generation')! } : {}),
    ...(owner && typeof owner['pid'] === 'number' && typeof owner['token'] === 'string' ? { owner: { pid: owner['pid'], token: owner['token'] } } : {}),
    ...(str('started_at') ? { started_at: str('started_at')! } : {}),
    ...(str('error') ? { error: str('error')! } : {}),
  };
}

/** Writes meeting.json whole, as one file: readers see the old or the new one. */
export async function writeManifest(folder: Extract<FolderState, { state: 'ok' }>, manifest: FolderManifest): Promise<void> {
  await atomicWrite(path.join(folder.dir, MANIFEST), `${JSON.stringify(manifest, null, 2)}\n`);
}

function fileList(raw: unknown): { name: string; sha256: string }[] | null {
  if (!Array.isArray(raw)) return null;
  const files: { name: string; sha256: string }[] = [];
  for (const f of raw) {
    const file = (f && typeof f === 'object' ? f : {}) as Record<string, unknown>;
    const name = file['name'];
    if (typeof name !== 'string' || !name || path.basename(name) !== name || name.startsWith('.') || typeof file['sha256'] !== 'string' || !SHA256.test(file['sha256'])) return null;
    files.push({ name, sha256: file['sha256'] });
  }
  return files;
}

/** A meeting's folder as it is now. A folder that cannot be read as one is `damaged`, never guessed at. */
export async function readFolder(ws: string, id: string): Promise<FolderState> {
  // isMeetingId already refuses separators and dots; checked again here in the form static analysis recognizes.
  const root = path.resolve(meetingsRoot(ws));
  const dir = path.resolve(folderPath(ws, id));
  if (!dir.startsWith(root + path.sep)) throw new Error('Invalid path traversal');
  const safe = await workspaceEntry(ws, dir).catch((err: NodeJS.ErrnoException) => (err.code === 'ENOENT' ? null : err));
  if (safe === null) return { state: 'none' };
  if (safe instanceof Error) return { state: 'damaged', reason: 'its folder is a link, or cannot be read' };
  if (!(await fsp.lstat(dir)).isDirectory()) return { state: 'damaged', reason: 'it is not a folder' };
  const raw = await fsp.lstat(path.join(dir, MANIFEST)).then((st) => (st.isFile() ? fsp.readFile(path.join(dir, MANIFEST), 'utf-8') : null), () => null);
  if (raw === null) return { state: 'damaged', reason: 'meeting.json is missing' };
  const manifest = parseManifest(raw, id);
  if (typeof manifest === 'string') return { state: 'damaged', reason: manifest };
  // Every folder it lists is checked, not only the meeting's own: a version or audio folder that is a link (to anywhere,
  // inside the workspace or out) would have its files read as this meeting's, wherever the link points.
  for (const sub of [...manifest.versions.map((v) => v.id), 'audio']) {
    const st = await fsp.lstat(path.join(dir, sub)).catch(() => null);
    if (st && (st.isSymbolicLink() || !st.isDirectory())) return { state: 'damaged', reason: `its ${sub} folder is a link, or not a folder` };
  }
  const version = manifest.versions.find((v) => v.id === manifest.current)!;
  return { state: 'ok', manifest, dir, version, versionDir: path.join(dir, version.id), audioDir: path.join(dir, 'audio') };
}

/**
 * Where a meeting's text lives now: its own folder, when there is one that belongs to this update, or null when it is
 * still in the update's materials/. A folder of another update, or a damaged one, is reported apart: its files are
 * never read as this meeting's.
 */
export async function folderOf(ws: string, u: Pick<ContextUpdate, 'id'>, m: Pick<HeldMeeting, 'id'>): Promise<Extract<FolderState, { state: 'ok' }> | { state: 'damaged' | 'other'; reason: string } | null> {
  if (!isMeetingId(m.id)) return null;
  const folder = await readFolder(ws, m.id);
  if (folder.state === 'none') return null;
  if (folder.state === 'damaged') return folder;
  if (folder.manifest.update_id !== u.id) return { state: 'other', reason: `its folder belongs to ${folder.manifest.update_id}` };
  return folder;
}

/** Where a file the folder lists is: its recordings in audio/, its text in the current version. */
function placeOf(folder: Extract<FolderState, { state: 'ok' }>, name: string): string | null {
  if (folder.manifest.audio.some((f) => f.name === name)) return folder.audioDir;
  return folder.version.files.some((f) => f.name === name) ? folder.versionDir : null;
}

/** The plain files the folder lists (the current version's text and the recordings) that are there now, by name. */
export async function folderFiles(folder: Extract<FolderState, { state: 'ok' }>): Promise<Set<string>> {
  const present = new Set<string>();
  for (const f of [...folder.version.files, ...folder.manifest.audio]) {
    if (await fsp.lstat(path.join(placeOf(folder, f.name)!, f.name)).then((st) => st.isFile(), () => false)) present.add(f.name);
  }
  return present;
}

/** Where to read one file of a meeting now: its folder's current version when it lists it, else the update's materials. */
export interface MeetingFiles {
  /** The folder holding its text, or null when it has none (kept before meeting folders, or not done yet). */
  folder: Extract<FolderState, { state: 'ok' }> | null;
  /** Why the folder cannot be used, when it is damaged or another update's. Its text is then not shown. */
  problem: string | null;
  /** The meeting's files that are there now, wherever they are. */
  present: Set<string>;
  /** The full path of a file of the meeting, or null when it is not there. */
  path(name: string): Promise<string | null>;
  /** The file's path from the workspace root, with "/", for a file that is there. */
  relative(name: string): string;
}

export async function meetingFiles(ws: string, u: Pick<ContextUpdate, 'id'> & { material_files?: { name: string }[]; meeting_upgrades?: { meeting: string; result: string }[] }, m: Pick<HeldMeeting, 'id' | 'files'> & { key?: string }, materialNames?: Set<string>): Promise<MeetingFiles> {
  const materials = path.join(ws, 'context-updates', u.id, 'materials');
  // An older meeting whose folder did not match what its upgrade checked: read from its update, where the reviewed
  // copies still are; the folder is left as it is.
  const blocked = m.key !== undefined && (u.meeting_upgrades ?? []).some((x) => x.meeting === m.key && x.result === 'blocked');
  const found = blocked ? { state: 'damaged' as const, reason: 'its folder does not match what was reviewed' } : await folderOf(ws, u, m);
  const folder = found && found.state === 'ok' ? found : null;
  const problem = found && found.state !== 'ok' ? found.reason : null;
  const inFolder = folder ? await folderFiles(folder) : new Set<string>();
  const listed = new Set(folder ? [...folder.version.files, ...folder.manifest.audio].map((f) => f.name) : []);
  const inMaterials = materialNames ?? new Set((u.material_files ?? []).map((f) => f.name));
  const present = new Set<string>();
  for (const f of m.files) if (inFolder.has(f) || (!listed.has(f) && inMaterials.has(f))) present.add(f);
  // A file the folder lists belongs to the folder: one of the same name left in materials/ is not read instead.
  const where = (name: string) => (folder && listed.has(name) ? placeOf(folder, name)! : materials);
  return {
    folder, problem, present,
    path: (name) => (m.files.includes(name) ? fileInside(where(name), name).catch(() => null) : Promise.resolve(null)),
    relative: (name) => path.relative(ws, path.join(where(name), name)).split(path.sep).join('/'),
  };
}

/**
 * Moves what a finished update keeps of its meetings (their text, and their recordings with Keep recordings) into their
 * own folders, and returns the names it may now remove from materials/: a file whose every meeting has it in a complete
 * folder. Anything not certain stays in materials/ as
 * before (a folder of another update, a damaged one, a copy that did not match), so nothing is lost.
 *
 * Each folder is written under a hidden name and renamed into place only once every file is copied, checked and listed,
 * so a folder that exists is complete. Run again after a crash, it finds the folder and only finishes the removal.
 */
export async function moveMeetingText(ws: string, u: ContextUpdate, meetings: HeldMeeting[], keep: Set<string>, now = new Date(), options: { keepMaterials?: boolean } = {}): Promise<Set<string>> {
  // Kept materials stay editable files of their update: the folder gets its own copy of a recording then, never a link
  // that an edit there would change under its recorded hash. Nothing is removable then either, so nothing is checked.
  const keepMaterials = options.keepMaterials === true;
  const materials = path.join(ws, 'context-updates', u.id, 'materials');
  const root = await workspaceEntry(ws, meetingsRoot(ws), true).catch(() => null);
  if (!root) return new Set();
  const owners = new Map<string, string[]>();
  const done = new Set<string>();
  // A handoff that cannot be read now waits for the next cleanup: no folder is written without its stretches, and
  // nothing leaves materials/ meanwhile.
  let handoff: Handoff | null;
  try { handoff = await readHandoff(ws, u.id); } catch { return new Set(); }
  for (const m of meetings) {
    const files = m.files.filter((f) => keep.has(f));
    if (!files.length || !m.linkable) continue;
    for (const f of files) owners.set(f, [...(owners.get(f) ?? []), m.id]);
    const existing = await folderOf(ws, u, m);
    if (existing?.state === 'ok') {
      // Moved before: the folder is complete. A file it does not list stays where it is.
      // Removable only when the folder still holds the very bytes it listed: it may have been made weeks ago, and the
      // file in materials/ can be the last good copy.
      if (keepMaterials) continue;
      const first = existing.manifest.versions.find((v) => v.id === FIRST_VERSION);
      const held = [
        ...(first?.files ?? []).map((f) => ({ ...f, at: path.join(existing.dir, FIRST_VERSION, f.name) })),
        ...existing.manifest.audio.map((f) => ({ ...f, at: path.join(existing.dir, 'audio', f.name) })),
      ];
      for (const f of held) {
        if (!files.includes(f.name)) continue;
        // Only a file still in materials/ can be removed, so only then is its folder copy read: a recording can be
        // gigabytes, and a meeting page reads its update's cleanup every time it opens.
        if (!(await fsp.lstat(path.join(materials, f.name)).then((st) => st.isFile(), () => false))) continue;
        if (await sameBytes(f.at, f.sha256)) done.add(`${m.id}\0${f.name}`);
      }
      continue;
    }
    if (existing) continue;
    const speakers = handoff?.meetings.find((h) => h.meeting === m.id) ?? null;
    const written = await writeFolder(ws, u, m, files, materials, now, (name) => recordedHash(u, name), speakers, keepMaterials ? 'copy' : 'link').catch(() => null);
    if (written) for (const name of written) done.add(`${m.id}\0${name}`);
  }
  const removable = new Set<string>();
  for (const [file, ids] of owners) if (ids.every((id) => done.has(`${id}\0${file}`))) removable.add(file);
  return removable;
}

/** Writes one meeting's folder whole, or nothing. Returns the files it holds, or null when the folder was not made. */
async function writeFolder(ws: string, u: ContextUpdate, m: HeldMeeting, files: string[], materials: string, now: Date, recorded: (name: string) => string | null, speakers: HandoffMeeting | null, audioMode: 'copy' | 'link'): Promise<string[] | null> {
  const draft = await newDraft(ws, m.id, now);
  try {
    const listed: FolderVersion['files'] = [];
    const audio: FolderManifest['audio'] = [];
    for (const name of files) {
      const from = path.join(materials, name);
      // Only a plain file of materials/, never a link or a folder with a kept name. One the handoff has speakers for
      // must be there: without it the folder would be written without them for good, so it waits for the next cleanup.
      if (!(await fsp.lstat(from).then((st) => st.isFile(), () => false))) {
        if (speakers?.recordings.some((r) => r.transcript.name === name || r.audio?.name === name)) return null;
        continue;
      }
      const text = isMeetingText(name);
      const sha256 = await place(from, path.join(draft, text ? FIRST_VERSION : 'audio', name), recorded(name), text ? 'copy' : audioMode);
      if (!sha256) return null;
      (text ? listed : audio).push({ name, sha256 });
    }
    if (!listed.length && !audio.length) return null;
    await finishDraft(draft, u, m, speakers, listed, audio, now);
    // Fails when a folder of that name appeared meanwhile: that one is left as it is, and nothing is removed.
    await fsp.rename(draft, folderPath(ws, m.id));
    return [...listed, ...audio].map((f) => f.name);
  } catch {
    return null;
  } finally {
    await fsp.rm(draft, { recursive: true, force: true });
  }
}

/** A new private draft of a meeting's folder, with its first version and audio folders; drafts a crash left go first. */
async function newDraft(ws: string, id: string, now: Date): Promise<string> {
  const root = meetingsRoot(ws);
  await fsp.mkdir(root, { recursive: true });
  await removeStaleDrafts(root, id, now);
  const draft = path.join(root, `.${id}.${randomUUID()}.draft`);
  await fsp.mkdir(path.join(draft, FIRST_VERSION), { recursive: true });
  await fsp.mkdir(path.join(draft, 'audio'), { recursive: true });
  return draft;
}

/** Writes the draft's meeting.json: its reviewed version with the speakers of each recording, and a receipt if given. */
async function finishDraft(draft: string, u: ContextUpdate, m: HeldMeeting, speakers: HandoffMeeting | null, listed: FolderVersion['files'], audio: FolderManifest['audio'], now: Date, migration?: MigrationReceipt): Promise<FolderManifest> {
  const originals = await originalsOf(u, m, speakers, listed, audio, path.join(draft, FIRST_VERSION), path.join(draft, 'audio'));
  const manifest: FolderManifest = {
    schema: 1, id: m.id, update_id: u.id, current: FIRST_VERSION,
    versions: [{ id: FIRST_VERSION, at: now.toISOString(), made_from: 'review', files: listed, ...(originals.length ? { originals } : {}) }], audio,
    ...(migration ? { migration } : {}),
  };
  await atomicWrite(path.join(draft, MANIFEST), `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}

/** A file of a meeting kept before meeting folders, chosen for its folder: owned by it alone, with the hash its review recorded. */
export interface LegacyFile { name: string; sha256: string; kind: 'text' | 'audio' }

/** A complete private draft of an upgraded meeting's folder, waiting to be renamed into place (see publishDraft). */
export interface LegacyDraft { dir: string; manifest: FolderManifest }

/**
 * Copies the chosen files of a meeting kept before meeting folders from its update's materials into a private draft:
 * text into v1/, recordings into audio/, always as copies (never a link: the materials stay the update's own and keep
 * every path a task pinned). Each copy is checked against the hash the review recorded; one whose bytes differ is left
 * out and said so in the receipt. `draft` is null when nothing is left to install (never an empty meeting), with every
 * file left and why. `stamps` say which file each copy came from, so the caller can check it is still that file before
 * publishing. Throws when a file disappears or cannot be copied, so the upgrade is tried again later. Nothing is published.
 */
export async function draftLegacyFolder(ws: string, u: ContextUpdate, m: HeldMeeting, files: LegacyFile[], skipped: MigrationReceipt['skipped'], speakers: HandoffMeeting | null, now: Date): Promise<{ draft: LegacyDraft | null; skipped: MigrationReceipt['skipped']; stamps: { name: string; ino: number; size: number; mtimeMs: number }[] }> {
  // The update's own materials folder, with no link on the way: checked again here, as the copy starts.
  const materials = await workspaceEntry(ws, path.join(ws, 'context-updates', u.id, 'materials'));
  const draft = await newDraft(ws, m.id, now);
  try {
    const listed: FolderVersion['files'] = [];
    const audio: FolderManifest['audio'] = [];
    const left = [...skipped];
    const stamps: { name: string; ino: number; size: number; mtimeMs: number }[] = [];
    for (const f of files) {
      // One plain name, joined only to these two folders: never a path from the update's records.
      if (!plainName(f.name)) throw new Error('Invalid file name');
      const from = path.join(materials, f.name);
      const into = path.join(draft, f.kind === 'text' ? FIRST_VERSION : 'audio');
      const to = path.join(into, f.name);
      if (path.dirname(from) !== materials || path.dirname(to) !== into) throw new Error('Invalid path traversal');
      const st = await fsp.lstat(from);
      if (!st.isFile()) throw new Error(`${f.name} is no longer an ordinary file of its update`);
      stamps.push({ name: f.name, ino: st.ino, size: st.size, mtimeMs: st.mtimeMs });
      const sha256 = await place(from, to, f.sha256, 'copy');
      if (!sha256) {
        await fsp.rm(to, { force: true });
        left.push({ name: f.name, reason: 'changed' });
        continue;
      }
      (f.kind === 'text' ? listed : audio).push({ name: f.name, sha256 });
    }
    if (!listed.length && !audio.length) {
      await fsp.rm(draft, { recursive: true, force: true });
      return { draft: null, skipped: left, stamps: [] };
    }
    const migration: MigrationReceipt = { update_id: u.id, meeting: m.id, at: now.toISOString(), sources: [...listed, ...audio], skipped: left };
    const manifest = await finishDraft(draft, u, m, speakers, listed, audio, now, migration);
    return { draft: { dir: draft, manifest }, skipped: left, stamps: stamps.filter((x) => migration.sources.some((s) => s.name === x.name)) };
  } catch (err) {
    await fsp.rm(draft, { recursive: true, force: true });
    throw err;
  }
}

/** One plain file name, as meeting.json lists them: no folder, no dot first, nothing a path could be made of. */
function plainName(name: string): boolean {
  return typeof name === 'string' && name.length > 0 && Buffer.byteLength(name) <= 200 && path.basename(name) === name && !name.startsWith('.')
    && !name.includes('\0') && !name.includes('/') && !name.includes('\\') && name !== '..';
}

/**
 * A recording an upgrade left out for lack of disk room, copied later into a private draft (its audio/ only), checked
 * against the hash the review recorded. Returns what was copied, what differed (left out), and which file each copy
 * came from, for the caller to check before installing it. Throws when a file cannot be read now; nothing is installed.
 */
export async function draftRecordings(ws: string, u: ContextUpdate, m: HeldMeeting, files: LegacyFile[], now: Date): Promise<{ dir: string; copied: { name: string; sha256: string }[]; changed: string[]; stamps: { name: string; ino: number; size: number; mtimeMs: number }[] }> {
  const materials = await workspaceEntry(ws, path.join(ws, 'context-updates', u.id, 'materials'));
  const dir = await newDraft(ws, m.id, now);
  try {
    const copied: { name: string; sha256: string }[] = [];
    const changed: string[] = [];
    const stamps: { name: string; ino: number; size: number; mtimeMs: number }[] = [];
    const into = path.join(dir, 'audio');
    for (const f of files) {
      if (f.kind !== 'audio' || !plainName(f.name)) throw new Error('Invalid file name');
      const from = path.join(materials, f.name);
      const to = path.join(into, f.name);
      if (path.dirname(from) !== materials || path.dirname(to) !== into) throw new Error('Invalid path traversal');
      const st = await fsp.lstat(from);
      if (!st.isFile()) throw new Error(`${f.name} is no longer an ordinary file of its update`);
      const sha256 = await place(from, to, f.sha256, 'copy');
      if (!sha256) { await fsp.rm(to, { force: true }); changed.push(f.name); continue; }
      stamps.push({ name: f.name, ino: st.ino, size: st.size, mtimeMs: st.mtimeMs });
      copied.push({ name: f.name, sha256 });
    }
    return { dir, copied, changed, stamps };
  } catch (err) {
    await fsp.rm(dir, { recursive: true, force: true });
    throw err;
  }
}

/**
 * Adds recordings copied by draftRecordings to an upgraded meeting's folder, under the folder's lock (the caller holds
 * it): each moved into audio/, listed with its hash, tied to its recording's original transcript in v1 (`sourceOf`
 * names the recording as queued), and added to the receipt. A recording already listed is left as it is; a file of
 * that name already in audio/ counts only when it has the same bytes (a crash before meeting.json was written).
 * Returns the names added.
 */
export async function installRecordings(folder: Extract<FolderState, { state: 'ok' }>, dir: string, copied: { name: string; sha256: string }[], sourceOf: (name: string) => string | null): Promise<string[]> {
  const manifest = folder.manifest;
  const receipt = manifest.migration;
  if (!receipt) throw new Error('This meeting was not upgraded');
  const added: { name: string; sha256: string }[] = [];
  await fsp.mkdir(folder.audioDir, { recursive: true });
  for (const f of copied) {
    if (manifest.audio.some((a) => a.name === f.name) || manifest.versions.some((v) => v.files.some((x) => x.name === f.name))) continue;
    const to = path.join(folder.audioDir, f.name);
    if (path.dirname(to) !== folder.audioDir) throw new Error('Invalid path traversal');
    const there = await fsp.lstat(to).catch(() => null);
    if (there) {
      if (!(await sameBytes(to, f.sha256))) throw new Error(`${f.name} is already in the meeting's folder with other bytes`);
    } else await fsp.rename(path.join(dir, 'audio', f.name), to);
    added.push(f);
  }
  if (!added.length) return [];
  const first = manifest.versions.find((v) => v.id === FIRST_VERSION);
  const originals = (first?.originals ?? []).map((o) => {
    const a = added.find((x) => sourceOf(x.name) === o.source.name && x.sha256 === o.source.sha256);
    return a && o.from === null ? { ...o, from: a } : o;
  });
  const names = new Set(added.map((a) => a.name));
  const next: FolderManifest = {
    ...manifest,
    versions: manifest.versions.map((v) => (v === first && first.originals ? { ...v, originals } : v)),
    audio: [...manifest.audio, ...added],
    migration: { ...receipt, sources: [...receipt.sources, ...added], skipped: receipt.skipped.filter((x) => !(names.has(x.name) && x.reason === 'no_room')) },
  };
  await writeManifest(folder, next);
  return [...names];
}

/** Renames a complete draft into place. Throws when a folder of that meeting appeared meanwhile: that one is left as it is. */
export async function publishDraft(ws: string, id: string, draft: LegacyDraft): Promise<void> {
  await fsp.rename(draft.dir, folderPath(ws, id));
}

/** Removes a draft that was not published. */
export async function discardDraft(draft: LegacyDraft): Promise<void> {
  await fsp.rm(draft.dir, { recursive: true, force: true });
}

/**
 * Whether an upgraded folder is exactly what its receipt says: the receipt lists at least one file, its first version
 * and its recordings are those files and no others, and each is there with its bytes. Checked before a retry counts an
 * earlier upgrade as done. Later versions are not part of it and stay as they are. Reads every listed file: call it
 * with no lock held.
 */
export async function receiptHolds(folder: Extract<FolderState, { state: 'ok' }>): Promise<boolean> {
  const receipt = folder.manifest.migration;
  const first = folder.manifest.versions.find((v) => v.id === FIRST_VERSION);
  if (!receipt || !first || !receipt.sources.length) return false;
  const installed = [...first.files.map((f) => ({ ...f, at: path.join(folder.dir, FIRST_VERSION, f.name) })), ...folder.manifest.audio.map((f) => ({ ...f, at: path.join(folder.dir, 'audio', f.name) }))];
  const key = (f: { name: string; sha256: string }) => `${f.name}\0${f.sha256}`;
  const listed = new Set(receipt.sources.map(key));
  if (listed.size !== receipt.sources.length || installed.length !== listed.size || !installed.every((f) => listed.has(key(f)))) return false;
  for (const f of installed) if (!(await sameBytes(f.at, f.sha256))) return false;
  return true;
}

/**
 * The speakers of each recording's transcript in a new v1, from what the files copied into it really are. Each comes
 * from the digest's record of the recording (`u.digest_meetings`: which transcript and audio, with hashes, and the names
 * the user gave), with its stretches from the handoff when that names the very same recording, transcript and audio. A
 * transcript not copied with its recorded hash gets no entry; stretches need the audio copied with its hash. Only
 * labels the copied transcript really has are kept.
 */
async function originalsOf(u: ContextUpdate, m: HeldMeeting, speakers: HandoffMeeting | null, listed: FolderVersion['files'], audio: FolderManifest['audio'], textDir: string, audioDir: string): Promise<OriginalSpeakers[]> {
  const recordings = m.origin === 'digest' ? u.digest_meetings.find((d) => d.id === m.id)?.recordings ?? [] : [];
  const out: OriginalSpeakers[] = [];
  for (const r of recordings.slice(0, MAX_ORIGINALS)) {
    if (out.some((o) => o.source.name === r.source) || !/^[0-9a-f]{64}$/.test(r.source_sha256)) continue;
    if (!listed.some((f) => f.name === r.transcript && f.sha256 === r.transcript_sha256)) continue;
    const handed = speakers?.recordings.find((h) => h.source.name === r.source && h.source.sha256 === r.source_sha256
      && h.transcript.name === r.transcript && h.transcript.sha256 === r.transcript_sha256 && (h.audio?.name ?? null) === r.file);
    const from = r.file ? audio.find((a) => a.name === r.file && a.sha256 === r.source_sha256) ?? null : null;
    // A copy that cannot be read now fails the folder (written again on the next cleanup), never a v1 without speakers.
    const text = decodeText(await fsp.readFile(path.join(textDir, r.transcript))) ?? '';
    const labels = transcriptSpeakers(text);
    const names = parseSpeakerNames(handed?.names ?? r.speaker_names ?? []).filter((n) => labels.has(n.label));
    // Stretches only when the handed audio, the queued recording and the copied audio are the very same bytes, the
    // recording's length is known, every stretch lies within it, and each label is one the copied transcript has.
    const sameAudio = Boolean(from && handed?.audio && handed.audio.sha256 === r.source_sha256 && from.sha256 === handed.audio.sha256);
    // The length: from the copied WAV's own header when it is one (independent of the handoff), else as handed over.
    const wav = from && sameAudio && path.extname(from.name).toLowerCase() === '.wav' ? await readWavFormat(path.join(audioDir, from.name)).catch((err: unknown) => (err instanceof WavError ? null : Promise.reject(err))) : undefined;
    const length = wav === null ? undefined : wav ? Math.min(wav.duration, handed?.seconds ?? wav.duration) : handed?.seconds;
    const fits = (v: SpeakerVoices['voices'][number]) => labels.has(v.label) && v.intervals.every(([, end]) => length !== undefined && end <= length + 0.5);
    const voices = sameAudio && handed && handed.voices.every(fits) ? handed.voices : [];
    out.push({ source: { name: r.source, sha256: r.source_sha256 }, from, transcript: r.transcript, transcript_sha256: r.transcript_sha256, voices, ...(names.length ? { names } : {}) });
  }
  return out;
}

/**
 * Puts one file into the draft and returns its SHA-256, or null when the bytes are not certain: they differ from the
 * hash recorded for them (`recorded`), or a copy does not read back the same.
 *
 * Text is always its own copy (a copy-on-write clone where the disk can make one, so still cheap): versions of a
 * meeting must never share a file, or editing one version's file in place would change every other version too. Only a
 * recording may be hard-linked (`link`), when it moves out of materials/: it can be gigabytes, it is not versioned, and
 * its link in materials/ is removed once the folder is complete. Either way the bytes are hashed, and checked against
 * the recorded hash when there is one.
 */
export async function place(from: string, to: string, recorded: string | null, how: 'copy' | 'link' = 'copy'): Promise<string | null> {
  if (how === 'link' && await fsp.link(from, to).then(() => true, () => false)) {
    const { sha256 } = await hashFile(to);
    return !recorded || recorded === sha256 ? sha256 : null;
  }
  await fsp.copyFile(from, to, fsConstants.COPYFILE_EXCL | fsConstants.COPYFILE_FICLONE);
  const [a, b] = await Promise.all([hashFile(from), hashFile(to)]);
  return a.sha256 === b.sha256 && a.size === b.size && (!recorded || recorded === a.sha256) ? b.sha256 : null;
}

/** Whether a plain file is there with these bytes. */
async function sameBytes(file: string, sha256: string): Promise<boolean> {
  if (!(await fsp.lstat(file).then((st) => st.isFile(), () => false))) return false;
  return (await hashFile(file).catch(() => null))?.sha256 === sha256;
}

async function removeStaleDrafts(root: string, id: string, now: Date): Promise<void> {
  for (const name of await fsp.readdir(root).catch(() => [] as string[])) {
    if (!name.startsWith(`.${id}.`) || !name.endsWith('.draft')) continue;
    const st = await fsp.lstat(path.join(root, name)).catch(() => null);
    if (st?.isDirectory() && now.getTime() - st.mtimeMs > STALE_DRAFT_MS) await fsp.rm(path.join(root, name), { recursive: true, force: true });
  }
}

/** Moves the folders of an update's meetings to the trash with it, so none is left that no update lists. */
export async function trashFoldersOf(ws: string, u: ContextUpdate, meetings: HeldMeeting[], now = new Date()): Promise<string[]> {
  const moved: string[] = [];
  for (const m of meetings) {
    const folder = await folderOf(ws, u, m);
    if (folder?.state !== 'ok') continue;
    moved.push(await moveToTrash(ws, await workspaceEntry(ws, folder.dir), now));
  }
  return moved;
}

/**
 * The meeting folders an update's v1 came from, read from meeting.json alone: for System cleanup, which must not
 * remove an update while one of its meetings still keeps text, nor leave its emptied folders behind.
 */
export async function foldersOfUpdate(ws: string, updateId: string): Promise<{ dir: string; hasText: boolean }[]> {
  const root = await workspaceEntry(ws, meetingsRoot(ws)).catch(() => null);
  if (!root) return [];
  const out: { dir: string; hasText: boolean }[] = [];
  for (const name of await fsp.readdir(root).catch(() => [] as string[])) {
    if (!isMeetingId(name)) continue;
    const folder = await readFolder(ws, name);
    if (folder.state !== 'ok' || folder.manifest.update_id !== updateId) continue;
    out.push({ dir: folder.dir, hasText: (await folderFiles(folder)).size > 0 });
  }
  return out;
}
