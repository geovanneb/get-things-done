import * as path from 'path';
import { promises as fsp } from 'fs';
import { ContextUpdateService } from './contextUpdateService';
import { isMeetingId } from './meetingLibrary';
import { meetingsRoot, parseManifest, readFolder, writeManifest, type FolderAudio, type FolderManifest, type FolderState, type RemovedAudio } from './meetingFolder';
import { withFolderLock } from './meetingVersions';
import { trashDir } from './trash';
import { atomicWrite } from '../utils/atomicWrite';
import { parseMarkdown } from '../utils/markdown';
import { workspaceEntry } from '../utils/files';
import { lapsedFiles, readRetention, temporaryFiles, voiceClock, type Retention } from './voiceRetention';

/**
 * Removing recordings kept for voices (voiceRetention.ts) once they are no longer kept: their time is up, temporary
 * keeping was stopped, or the user chose Remove now. Everything here may be cut short and run again:
 *
 * - in a meeting's folder, under its lock: meeting.json first records the recording as going (`audio_removed`, with
 *   `pending`), then the file is removed, then the record is marked done. A Transcribe again of it is stopped there.
 * - in an update's materials (a digest not reviewed yet, or one whose folder is not written): the update's own record
 *   of the deadline says the file goes, so the file is simply removed while the update keeps that record.
 * - in the trash: a meeting's folder or an update put there keeps its deadlines, and is cleaned up the same way.
 *
 * Only a recording kept for voices is ever removed here: never one kept for good, never a file the user kept with an
 * update (`temporaryFiles` leaves those out), and never a remembered voice.
 */

type Folder = Extract<FolderState, { state: 'ok' }>;

/** Marks `going` (recordings of the folder) as removed now, by the user. */
function markRemoved(m: FolderManifest, going: FolderAudio[], now: string): FolderManifest {
  if (!going.length) return m;
  const names = new Set(going.map((a) => a.name));
  const removed: RemovedAudio[] = going.map((a) => ({ name: a.name, sha256: a.sha256, at: now, why: 'removed', pending: true }));
  return { ...m, audio: m.audio.filter((a) => !names.has(a.name)), audio_removed: [...(m.audio_removed ?? []).filter((r) => !names.has(r.name)), ...removed] };
}

/**
 * Records and removes, in one meeting folder's `dir`, the recordings it lists as going: the record first, then each
 * file, then the record marked done. A Transcribe again of a recording that goes is stopped. Returns how many went.
 */
async function settle(dir: string, manifest: FolderManifest, write: (m: FolderManifest) => Promise<void>): Promise<number> {
  let m = manifest;
  if (m.transcribe && !m.audio.some((a) => a.name === m.transcribe!.file)) {
    const { transcribe: _stopped, ...rest } = m;
    m = rest;
  }
  const pending = (m.audio_removed ?? []).filter((r) => r.pending && !m.audio.some((a) => a.name === r.name));
  if (!pending.length) {
    if (m !== manifest) await write(m);
    return 0;
  }
  await write(m);
  const audioDir = path.join(dir, 'audio');
  const st = await fsp.lstat(audioDir).catch(() => null);
  if (st && st.isDirectory() && !st.isSymbolicLink()) {
    for (const r of pending) if (path.basename(r.name) === r.name) await fsp.rm(path.join(audioDir, r.name), { force: true });
  }
  await write({ ...m, audio_removed: (m.audio_removed ?? []).map((r) => (r.pending ? { name: r.name, sha256: r.sha256, at: r.at, why: r.why } : r)) });
  return pending.length;
}

/**
 * In a meeting's folder, under its lock: removes the recordings kept for voices that are no longer kept, and with
 * `removeNow` every one it still keeps for voices. Returns how many went.
 */
export async function settleFolder(ws: string, id: string, removeNow = false): Promise<number> {
  return withFolderLock(ws, id, async () => {
    const folder = await readFolder(ws, id);
    if (folder.state !== 'ok') return 0;
    const going = removeNow ? folder.manifest.audio.filter((a) => a.until) : [];
    return settle(folder.dir, markRemoved(folder.manifest, going, voiceClock.now().toISOString()), (m) => writeManifest(folder as Folder, m));
  });
}

/** Whether a folder, as read, has recordings kept for voices still to remove. */
const owes = (m: FolderManifest) => (m.audio_removed ?? []).some((r) => r.pending) || Boolean(m.transcribe && !m.audio.some((a) => a.name === m.transcribe!.file));

let lastSweep = 0;

/**
 * Removes every recording kept for voices that is no longer kept: in meeting folders, in updates' materials and in the
 * trash. At most once every `minIntervalMs` (0: now). Never throws; returns how many files went.
 */
export async function sweepVoiceRecordings(ws: string, minIntervalMs = 0): Promise<number> {
  const at = Date.now();
  if (minIntervalMs && at - lastSweep < minIntervalMs) return 0;
  lastSweep = at;
  let removed = 0;
  const retention = await readRetention().catch(() => null);
  if (!retention) return 0;
  const now = voiceClock.now();
  // Meeting folders: as read, a recording whose time is up is already listed as going.
  const root = await workspaceEntry(ws, meetingsRoot(ws)).catch(() => null);
  for (const name of root ? await fsp.readdir(root).catch(() => [] as string[]) : []) {
    if (!isMeetingId(name)) continue;
    const folder = await readFolder(ws, name).catch(() => null);
    if (folder?.state !== 'ok' || !owes(folder.manifest)) continue;
    removed += await settleFolder(ws, name).catch((err: Error) => { console.error(`[voice recordings] ${name}: ${err.message}`); return 0; });
  }
  // Updates' materials: a digest kept the recording there until its meeting's folder takes it.
  for (const u of await new ContextUpdateService().list().catch(() => [])) {
    if (!u.digest_meetings.length) continue;
    removed += await removeFromMaterials(ws, path.join(ws, 'context-updates', u.id, 'materials'), lapsedFiles(u, retention, now).keys());
  }
  removed += await sweepTrash(ws, retention, now);
  return removed;
}

async function removeFromMaterials(ws: string, dir: string, names: Iterable<string>): Promise<number> {
  const materials = await workspaceEntry(ws, dir).catch(() => null);
  if (!materials) return 0;
  let removed = 0;
  for (const name of names) {
    if (path.basename(name) !== name || name.startsWith('.')) continue;
    const file = path.join(materials, name);
    if (!(await fsp.lstat(file).then((st) => st.isFile(), () => false))) continue;
    await fsp.rm(file, { force: true });
    removed++;
  }
  return removed;
}

/** The trash: a meeting's folder or an update put there keeps its recordings' deadlines, and they hold there too. */
async function sweepTrash(ws: string, retention: Pick<Retention, 'revoked_at'>, now: Date): Promise<number> {
  const trash = await workspaceEntry(ws, trashDir(ws)).catch(() => null);
  if (!trash) return 0;
  let removed = 0;
  for (const entry of await fsp.readdir(trash, { withFileTypes: true }).catch(() => [])) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(trash, entry.name);
    const manifest = await fsp.lstat(path.join(dir, 'meeting.json')).then((st) => st.isFile(), () => false);
    if (manifest) {
      try {
        const raw = await fsp.readFile(path.join(dir, 'meeting.json'), 'utf-8');
        const id = (JSON.parse(raw) as { id?: unknown }).id;
        const m = typeof id === 'string' && isMeetingId(id) ? parseManifest(raw, id, retention, now) : null;
        if (m && typeof m !== 'string' && owes(m)) {
          removed += await settle(dir, m, (next) => atomicWrite(path.join(dir, 'meeting.json'), `${JSON.stringify(next, null, 2)}\n`));
        }
      } catch (err) {
        console.error(`[voice recordings] trash ${entry.name}: ${(err as Error).message}`);
      }
      continue;
    }
    const update = await fsp.readFile(path.join(dir, 'update.md'), 'utf-8').catch(() => null);
    if (update === null) continue;
    try {
      const data = parseMarkdown(update).data as Record<string, unknown>;
      const digest = digestOf(data['digest_meetings']);
      if (digest.length) removed += await removeFromMaterials(ws, path.join(dir, 'materials'), lapsedFiles({ digest_meetings: digest }, retention, now).keys());
    } catch (err) {
      console.error(`[voice recordings] trash ${entry.name}: ${(err as Error).message}`);
    }
  }
  return removed;
}

/** An update's digest meetings as stored, as far as its recordings' files and deadlines go. */
function digestOf(raw: unknown): Parameters<typeof temporaryFiles>[0]['digest_meetings'] {
  if (!Array.isArray(raw)) return [];
  const obj = (v: unknown) => (v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {});
  const s = (v: unknown) => (typeof v === 'string' ? v : undefined);
  return raw.map((m) => {
    const o = obj(m);
    return {
      files: (Array.isArray(o['files']) ? o['files'] : []).flatMap((f) => (typeof obj(f)['file'] === 'string' ? [{ file: obj(f)['file'] as string }] : [])),
      recordings: (Array.isArray(o['recordings']) ? o['recordings'] : []).map((r) => {
        const x = obj(r);
        // Any deadline field, even a damaged one, marks a recording kept for voices; parseTemporary decides the rest.
        const temporary = x['audio_until'] !== undefined || x['audio_since'] !== undefined;
        return { file: s(x['file']) ?? null, ...(temporary ? { audio_until: String(x['audio_until'] ?? ''), audio_since: String(x['audio_since'] ?? '') } : {}) };
      }),
    };
  });
}

/**
 * Bytes of recordings kept for voices now, across meeting folders and updates' materials (a recording in both counts
 * twice: it may be two copies). For the limit when a digest keeps another one.
 */
export async function temporaryBytes(ws: string): Promise<number> {
  const retention = await readRetention();
  let total = 0;
  const size = (file: string) => fsp.lstat(file).then((st) => (st.isFile() ? st.size : 0), () => 0);
  const root = await workspaceEntry(ws, meetingsRoot(ws)).catch(() => null);
  for (const name of root ? await fsp.readdir(root).catch(() => [] as string[]) : []) {
    if (!isMeetingId(name)) continue;
    const folder = await readFolder(ws, name).catch(() => null);
    if (folder?.state !== 'ok') continue;
    for (const a of folder.manifest.audio) if (a.until) total += await size(path.join(folder.audioDir, a.name));
  }
  for (const u of await new ContextUpdateService().list()) {
    if (!u.digest_meetings.length) continue;
    const over = lapsedFiles(u, retention);
    for (const name of temporaryFiles(u).keys()) {
      if (!over.has(name) && path.basename(name) === name) total += await size(path.join(ws, 'context-updates', u.id, 'materials', name));
    }
  }
  return total;
}
