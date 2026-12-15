import * as path from 'path';
import { promises as fsp } from 'fs';
import { ContextUpdateService, withCorrectionsLock } from './contextUpdateService';
import { isMeetingId } from './meetingLibrary';
import { meetingsRoot, parseManifest, readFolder, removeAbandonedDrafts, writeManifest, type FolderAudio, type FolderManifest, type FolderState, type RemovedAudio } from './meetingFolder';
import { withFolderLock } from './meetingVersions';
import { trashDir } from './trash';
import { atomicWrite } from '../utils/atomicWrite';
import { parseMarkdown } from '../utils/markdown';
import { workspaceEntry } from '../utils/files';
import { withWorkspacePath } from './workspace';
import { removeOwned } from './voiceFiles';
import { lapsedFiles, readRetention, temporaryFiles, temporaryHashes, voiceClock, type Retention } from './voiceRetention';

/**
 * Removing recordings kept for voices (voiceRetention.ts) once they are no longer kept: their time is up, temporary
 * keeping was stopped, or the user chose Remove now. Everything here may be cut short and run again:
 *
 * - in a meeting's folder, under the corrections lock (which trash and restore take) and the folder's lock:
 *   meeting.json first records the recording as going (`audio_removed`, with `pending`), then the file is removed, then
 *   the record is settled. A Transcribe again of it is stopped there.
 * - in an update's materials (a digest not reviewed yet, a copy left by an install cut short, or one removed now),
 *   under the update's own queue (ContextUpdateService.retireTemporaryMaterials).
 * - in the trash, under the corrections lock: a meeting's folder or an update put there keeps its deadlines.
 *
 * A file is removed only when it is still the very recording recorded (name and hash, a plain file reached without a
 * link). One replaced by hand stays where it is (and is reported); one that cannot be read now stays pending. Only a
 * recording kept for voices is ever removed here: never one kept for good, never a file the user kept with an update,
 * and never a remembered voice. Every sweep is bound to one workspace, for its whole run.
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
 * file (only the recorded bytes), then the record settled. One that could not be told stays pending. A Transcribe again
 * of a recording that goes is stopped. Returns how many files went.
 */
async function settle(ws: string, dir: string, manifest: FolderManifest, write: (m: FolderManifest) => Promise<void>): Promise<number> {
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
  let removed = 0;
  const outcome = new Map<RemovedAudio, 'settled' | 'changed' | 'pending'>();
  for (const r of pending) {
    const result = await removeOwned(ws, path.join(dir, 'audio'), r.name, r.sha256);
    if (result === 'removed') removed++;
    if (result === 'changed') console.error(`[voice recordings] ${path.basename(dir)}: ${r.name} was replaced by another file, so it was left where it is`);
    outcome.set(r, result === 'failed' ? 'pending' : result === 'changed' ? 'changed' : 'settled');
  }
  await write({
    ...m, audio_removed: (m.audio_removed ?? []).map((r) => {
      const o = outcome.get(r);
      if (!o || o === 'pending') return r;
      return { name: r.name, sha256: r.sha256, at: r.at, why: r.why, ...(o === 'changed' ? { changed: true as const } : {}) };
    }),
  });
  return removed;
}

/**
 * In a meeting's folder: removes the recordings kept for voices that are no longer kept, and with `removeNow` every one
 * it still keeps for voices. Under the corrections lock (a trash or restore never moves the folder meanwhile), then the
 * folder's. Returns how many files went.
 */
export async function settleFolder(ws: string, id: string, removeNow = false): Promise<number> {
  return withWorkspacePath(ws, () => withCorrectionsLock(() => withFolderLock(ws, id, async () => {
    const folder = await readFolder(ws, id);
    if (folder.state !== 'ok') return 0;
    const going = removeNow ? folder.manifest.audio.filter((a) => a.until) : [];
    return settle(ws, folder.dir, markRemoved(folder.manifest, going, voiceClock.now().toISOString()), (m) => writeManifest(folder as Folder, m));
  })));
}

/** Whether a folder, as read, has recordings kept for voices still to remove. */
const owes = (m: FolderManifest) => (m.audio_removed ?? []).some((r) => r.pending) || Boolean(m.transcribe && !m.audio.some((a) => a.name === m.transcribe!.file));

let lastSweep: { workspace: string; at: number } | undefined;

/**
 * Removes every recording kept for voices that is no longer kept, in `ws` only: in meeting folders (and drafts an
 * install cut short left), in updates' materials and in the trash. At most once every `minIntervalMs` (0: now).
 * Never throws; returns how many files went.
 */
export async function sweepVoiceRecordings(ws: string, minIntervalMs = 0): Promise<number> {
  const at = Date.now();
  if (lastSweep?.workspace === ws && at >= lastSweep.at && at - lastSweep.at < minIntervalMs) return 0;
  lastSweep = { workspace: ws, at };
  return withWorkspacePath(ws, async () => {
    let removed = 0;
    const retention = await readRetention(ws).catch(() => null);
    if (!retention) return 0;
    const now = voiceClock.now();
    await removeAbandonedDrafts(ws).catch(() => 0);
    const root = await workspaceEntry(ws, meetingsRoot(ws)).catch(() => null);
    for (const name of root ? await fsp.readdir(root).catch(() => [] as string[]) : []) {
      if (!isMeetingId(name)) continue;
      const folder = await readFolder(ws, name).catch(() => null);
      if (folder?.state !== 'ok' || !owes(folder.manifest)) continue;
      removed += await settleFolder(ws, name).catch((err: Error) => { console.error(`[voice recordings] ${name}: ${err.message}`); return 0; });
    }
    const updates = new ContextUpdateService();
    for (const u of await updates.list().catch(() => [])) {
      if (!temporaryFiles(u).size) continue;
      removed += await updates.retireTemporaryMaterials(u.id).catch((err: Error) => { console.error(`[voice recordings] ${u.id}: ${err.message}`); return 0; });
    }
    removed += await withCorrectionsLock(() => sweepTrash(ws, retention, now)).catch(() => 0);
    return removed;
  });
}

/** The trash: a meeting's folder or an update put there keeps its recordings' deadlines, and they hold there too. */
async function sweepTrash(ws: string, retention: Pick<Retention, 'revoked_at'>, now: Date): Promise<number> {
  const trash = await workspaceEntry(ws, trashDir(ws)).catch(() => null);
  if (!trash) return 0;
  let removed = 0;
  for (const entry of await fsp.readdir(trash, { withFileTypes: true }).catch(() => [])) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(trash, entry.name);
    try {
      const update = await readTrashedUpdate(dir);
      if (update) {
        const hashes = temporaryHashes(update);
        for (const name of lapsedFiles(update, retention, now).keys()) {
          const sha = hashes.get(name);
          if (sha && await removeOwned(ws, path.join(dir, 'materials'), name, sha) === 'removed') removed++;
        }
        continue;
      }
      const raw = await fsp.readFile(path.join(dir, 'meeting.json'), 'utf-8').catch(() => null);
      if (raw === null) continue;
      const id = (JSON.parse(raw) as { id?: unknown }).id;
      const m = typeof id === 'string' && isMeetingId(id) ? parseManifest(raw, id, retention, now) : null;
      if (m && typeof m !== 'string' && owes(m)) {
        const file = await workspaceEntry(ws, path.join(dir, 'meeting.json'));
        removed += await settle(ws, dir, m, (next) => atomicWrite(file, `${JSON.stringify(next, null, 2)}\n`));
      }
    } catch (err) {
      console.error(`[voice recordings] trash ${entry.name}: ${(err as Error).message}`);
    }
  }
  return removed;
}

/** A trashed update's digest meetings as stored, as far as its recordings' files, hashes and deadlines go; null for anything else. */
async function readTrashedUpdate(dir: string): Promise<Parameters<typeof temporaryFiles>[0] | null> {
  const raw = await fsp.readFile(path.join(dir, 'update.md'), 'utf-8').catch(() => null);
  if (raw === null) return null;
  const data = parseMarkdown(raw).data as Record<string, unknown>;
  return { digest_meetings: digestOf(data['digest_meetings']) };
}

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
        return {
          file: s(x['file']) ?? null, ...(s(x['source_sha256']) ? { source_sha256: s(x['source_sha256']) } : {}),
          ...(temporary ? { audio_until: String(x['audio_until'] ?? ''), audio_since: String(x['audio_since'] ?? '') } : {}),
        };
      }),
    };
  });
}

/** meeting.json of a trashed folder, as far as its recordings go. */
async function trashedManifest(dir: string): Promise<{ audio?: { name?: unknown; until?: unknown }[]; audio_removed?: { name?: unknown }[] } | null> {
  const raw = await fsp.readFile(path.join(dir, 'meeting.json'), 'utf-8').catch(() => null);
  if (raw === null) return null;
  try { return JSON.parse(raw) as { audio?: { name?: unknown; until?: unknown }[]; audio_removed?: { name?: unknown }[] }; } catch { return {}; }
}

/**
 * Whether a file of the workspace is a recording kept for voices that is not to be served, for any route that serves
 * or packages workspace files (the workspace file route, @-mentions and task packages): a recording a meeting's folder
 * no longer lists, anything in a folder draft, a recording in an update's materials whose time is up or that its
 * meeting's folder removed, and a recording kept for voices in the trash. Decided by where the file really is.
 */
export async function retiredAudio(ws: string, full: string): Promise<boolean> {
  // Both as they really are on disk: a workspace reached through a link, or a name spelt another way, is the same file.
  const base = await fsp.realpath(ws).catch(() => path.resolve(ws));
  const real = await fsp.realpath(full).catch(() => path.resolve(full));
  const parts = path.relative(base, real).split(path.sep);
  if (parts[0] === 'meetings' && parts.length >= 2) {
    if (/^\..+\.draft$/.test(parts[1]!)) return true;
    if (parts.length !== 4 || parts[2] !== 'audio' || !isMeetingId(parts[1]!)) return false;
    const folder = await readFolder(ws, parts[1]!).catch(() => null);
    if (!folder || folder.state === 'none') return false;
    // A folder that cannot be read lists nothing: its recordings are not served until it can.
    return folder.state === 'damaged' || !folder.manifest.audio.some((a) => a.name === parts[3]);
  }
  if (parts[0] === 'context-updates' && parts.length === 4 && parts[2] === 'materials') {
    const updates = new ContextUpdateService();
    const update = await updates.stored(parts[1]!).catch(() => null);
    return Boolean(update && (await updates.retiredMaterials(update)).has(parts[3]!));
  }
  if (parts[0] === '.situation-board' && parts[1] === 'trash' && parts.length === 5) {
    const dir = path.join(base, ...parts.slice(0, 3));
    if (parts[3] === 'audio') {
      const m = await trashedManifest(dir);
      return Boolean(m && ((m.audio ?? []).some((a) => a.name === parts[4] && a.until !== undefined) || (m.audio_removed ?? []).some((r) => r.name === parts[4])));
    }
    if (parts[3] === 'materials') {
      const update = await readTrashedUpdate(dir).catch(() => null);
      return Boolean(update && temporaryFiles(update).has(parts[4]!));
    }
  }
  return false;
}

/**
 * Bytes on disk of recordings kept for voices, kept or still to be removed: in meeting folders, their drafts, updates'
 * materials and the trash (a recording in two places counts twice: it may be two copies). For the limit when a digest
 * keeps another one.
 */
export async function temporaryBytes(ws: string): Promise<number> {
  let total = 0;
  const size = (file: string) => fsp.lstat(file).then((st) => (st.isFile() ? st.size : 0), () => 0);
  const root = await workspaceEntry(ws, meetingsRoot(ws)).catch(() => null);
  for (const name of root ? await fsp.readdir(root).catch(() => [] as string[]) : []) {
    if (/^\..+\.draft$/.test(name)) {
      for (const f of await fsp.readdir(path.join(root!, name, 'audio')).catch(() => [] as string[])) total += await size(path.join(root!, name, 'audio', f));
      continue;
    }
    if (!isMeetingId(name)) continue;
    const folder = await readFolder(ws, name).catch(() => null);
    if (folder?.state !== 'ok') continue;
    for (const a of folder.manifest.audio) if (a.until) total += await size(path.join(folder.audioDir, a.name));
    for (const r of folder.manifest.audio_removed ?? []) if (r.pending || r.changed) total += await size(path.join(folder.audioDir, r.name));
  }
  for (const u of await new ContextUpdateService().list()) {
    for (const name of temporaryFiles(u).keys()) {
      if (path.basename(name) === name) total += await size(path.join(ws, 'context-updates', u.id, 'materials', name));
    }
  }
  const trash = await workspaceEntry(ws, trashDir(ws)).catch(() => null);
  for (const entry of trash ? await fsp.readdir(trash, { withFileTypes: true }).catch(() => []) : []) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(trash!, entry.name);
    const update = await readTrashedUpdate(dir).catch(() => null);
    if (update) for (const name of temporaryFiles(update).keys()) if (path.basename(name) === name) total += await size(path.join(dir, 'materials', name));
    const m = await trashedManifest(dir);
    for (const a of m?.audio ?? []) if (a.until !== undefined && typeof a.name === 'string' && path.basename(a.name) === a.name) total += await size(path.join(dir, 'audio', a.name));
    for (const r of m?.audio_removed ?? []) if (typeof r.name === 'string' && path.basename(r.name) === r.name) total += await size(path.join(dir, 'audio', r.name));
  }
  return total;
}
