import * as path from 'path';
import * as fsp from 'fs/promises';
import { createHash } from 'crypto';
import { TaskService } from './taskService';
import { WorkspaceService } from './workspace';
import { isBelow, workspaceEntry } from '../utils/files';
import { atomicWrite } from '../utils/atomicWrite';
import { parseMarkdown, stringifyMarkdown } from '../utils/markdown';
import { pptxToSlides, reportJson, type SlidesReport } from '../utils/pptxSlides';

/**
 * Team review of a deck (#578): a finished .pptx deliverable is converted into the files of a Claude Slides artifact,
 * so Claude Code can open it as a private artifact the team comments on, and later bring the feedback back into the
 * deck. The dashboard runs the conversion; Claude Code does everything that needs Claude (making the artifact,
 * reading comments, editing the deck) through the gtd-brainstorm skill.
 *
 * Each review is one folder in the task: `brainstorm/<subject>_<yymmdd>/` with
 *   brainstorm.md   the record (which task and deliverable, the deck's checksum, the artifact once made, the status)
 *   source/deck.pptx  the deck as it was converted (the baseline for bringing feedback back)
 *   conv/           the converted artifact files (project/…), pictures to upload (assets/…) and report.json
 *
 * The caller sends only the task and deliverable IDs. The deck is the deliverable's saved file, inside the task's
 * folder and reached through no link; the folder name is generated; every file name is fixed or generated. Opening
 * a review never changes the task or the deliverable.
 */

const tasks = new TaskService();
const workspace = new WorkspaceService();

const MAX_DECK_BYTES = 200 * 1024 * 1024;
const MAX_RECORD_BYTES = 256 * 1024;
const MAX_REVIEWS = 200;
/** Deliverable IDs as tasks hold them (DEL-01 from the dashboard, any short ID otherwise): letters, digits, _ and -. */
const DELIVERABLE_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/;
const TASK_ID = /^TASK-\d{4}-\d{4,}$/;
const RECORD = 'brainstorm.md';
const STATUSES: readonly ReviewStatus[] = ['converted', 'open', 'closed'];
/** A Claude artifact link, and an artifact's slug (UUID), as Claude Code records them. */
const ARTIFACT_URL = /^https:\/\/claude\.ai\/artifact\/[A-Za-z0-9_-]{8,64}$/;
const SLUG = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const FOLDER = /^[a-z0-9][a-z0-9-]{0,59}_\d{6}(?:-\d{1,3})?$/;

export type ReviewStatus = 'converted' | 'open' | 'closed';

export interface TeamReview {
  /** The review round: its folder's name, unique in the task. */
  round: string;
  /** Workspace-relative folder of the review. */
  folder: string;
  status: ReviewStatus;
  converted_at: string;
  /** The artifact's claude.ai link, once Claude Code made it. */
  artifact_url?: string;
  slides: number;
  /** What the artifact shows differently, in plain words. */
  not_converted: string[];
  /**
   * The deliverable's file changed since it was converted. Advisory (checked by size and time, then checksum): the
   * skill checks the checksum again before it applies feedback.
   */
  source_changed: boolean;
  /** Claude Code opened it and recorded everything feedback needs: the artifact, its link and the baseline version. */
  ready_for_feedback: boolean;
}

export interface TeamReviewState {
  /** Why the deck cannot be opened for team review; absent when it can. */
  unavailable?: string;
  /** The current review of this deliverable (the newest one not closed), if any. */
  review: TeamReview | null;
}

function httpError(status: number, message: string): Error {
  return Object.assign(new Error(message), { statusCode: status });
}

interface Resolved { ws: string; taskId: string; deliverableId: string; taskDir: string; title: string; deck?: string; unavailable?: string }

/** The task and its deliverable, and whether its file can be opened for team review. */
async function resolve(taskId: string, deliverableId: string): Promise<Resolved> {
  if (!TASK_ID.test(taskId)) throw httpError(400, 'Not a task ID.');
  if (!DELIVERABLE_ID.test(deliverableId)) throw httpError(400, 'Not a deliverable ID.');
  const ws = workspace.getWorkspacePath();
  const task = await tasks.getTask(taskId).catch(() => { throw httpError(404, 'Task not found.'); }) as unknown as Record<string, unknown>;
  const taskDir = path.dirname(String(task['path'] ?? ''));
  await workspaceEntry(ws, taskDir).catch(() => { throw httpError(400, 'This task\'s folder is reached through a link.'); });
  const matches = (Array.isArray(task['deliverables']) ? task['deliverables'] : []).filter((x: unknown) => (x as { id?: unknown })?.id === deliverableId) as Record<string, unknown>[];
  if (matches.length !== 1) throw httpError(404, matches.length ? 'This deliverable ID is on the task twice.' : 'This deliverable is not on the task.');
  const d = matches[0]!;
  const out: Resolved = { ws, taskId, deliverableId, taskDir, title: typeof task['title'] === 'string' ? task['title'] : taskId };
  const filePath = typeof d['file_path'] === 'string' ? d['file_path'].replace(/\\/g, '/') : '';
  if (path.basename(path.dirname(taskDir)) !== 'active') out.unavailable = 'Only active tasks can be opened for team review.';
  else if (d['status'] !== 'complete' || !filePath) out.unavailable = 'The deck is not finished yet.';
  else if (path.extname(filePath).toLowerCase() !== '.pptx') out.unavailable = 'Only PowerPoint decks (.pptx) can be opened for team review.';
  else {
    const deck = path.resolve(ws, filePath);
    if (!isBelow(taskDir, deck)) out.unavailable = 'The deck is not in this task\'s folder.';
    else {
      const stat = await workspaceEntry(ws, deck).then(() => fsp.lstat(deck)).catch(() => null);
      if (!stat?.isFile()) out.unavailable = 'The deck file is missing.';
      else if (stat.size > MAX_DECK_BYTES) out.unavailable = 'The deck is too large to open for team review.';
      else out.deck = deck;
    }
  }
  return out;
}

/** A short, safe folder subject from the deck's file name: lowercase letters, digits and dashes, no date suffix. */
export function reviewSubject(fileName: string, fallback: string): string {
  const base = path.basename(fileName, path.extname(fileName)).normalize('NFKD').toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').replace(/-?\d{6}$/, '').replace(/-+$/, '').slice(0, 40).replace(/-+$/, '');
  return base || fallback.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '') || 'deck';
}

function yymmdd(d: Date): string {
  return `${String(d.getFullYear() % 100).padStart(2, '0')}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
}

const sha256 = (data: Buffer) => createHash('sha256').update(data).digest('hex');

/** The deck's checksum, read again only when its size or modification time changed. */
const hashes = new Map<string, { size: number; mtimeMs: number; hash: string }>();
async function deckHash(ws: string, file: string): Promise<string | null> {
  if (!await workspaceEntry(ws, file).catch(() => null)) return null;
  const stat = await fsp.lstat(file).catch(() => null);
  if (!stat?.isFile()) return null;
  const known = hashes.get(file);
  if (known && known.size === stat.size && known.mtimeMs === stat.mtimeMs) return known.hash;
  const read = await readBounded(file).catch(() => null);
  if (!read) return null;
  const hash = sha256(read.data);
  if (hashes.size > 500) hashes.clear();
  hashes.set(file, { size: read.size, mtimeMs: read.mtimeMs, hash });
  return hash;
}

interface Found { dir: string; data: Record<string, unknown>; body: string }

/** The reviews of one deliverable in the task's brainstorm folder, newest first. Folders reached through a link are skipped. */
/** The team review record in a folder, when it is a valid one for this task and deliverable. */
async function readRecord(r: Resolved, dir: string): Promise<Found | null> {
  const found = await readAnyRecord(r.ws, r.taskId, dir);
  return found && found.data['deliverable'] === r.deliverableId ? found : null;
}

/** The team review record in a folder, when it is a valid one for this task (any of its deliverables). */
async function readAnyRecord(ws: string, taskId: string, dir: string): Promise<Found | null> {
  const file = path.join(dir, RECORD);
  try {
    await workspaceEntry(ws, file);
    const stat = await fsp.lstat(file);
    if (!stat.isFile() || stat.size > MAX_RECORD_BYTES) return null;
    const { data, content } = parseMarkdown(await fsp.readFile(file, 'utf-8'));
    const rec = data as Record<string, unknown>;
    if (rec['type'] !== 'team-review' || rec['task'] !== taskId || typeof rec['deliverable'] !== 'string' || !DELIVERABLE_ID.test(rec['deliverable'])) return null;
    if (!STATUSES.includes(rec['status'] as ReviewStatus) || typeof rec['converted_at'] !== 'string') return null;
    return { dir, data: rec, body: content };
  } catch {
    return null; // Not a review record: left alone.
  }
}

/** The task's brainstorm folder holds at most this many entries; beyond it nothing is read or written there. */
const MAX_ENTRIES = 2000;

/** The reviews of one deliverable in the task's brainstorm folder, newest first. Folders reached through a link are skipped. */
async function reviewsOf(r: Resolved): Promise<Found[]> {
  return newestFirst((await taskReviews(r.ws, r.taskId, r.taskDir)).filter((f) => f.data['deliverable'] === r.deliverableId));
}

/** Every valid review record of a task, any deliverable, read once each. */
async function taskReviews(ws: string, taskId: string, taskDir: string): Promise<Found[]> {
  const root = path.join(taskDir, 'brainstorm');
  if (!await workspaceEntry(ws, root).catch(() => null)) return [];
  const entries = await fsp.readdir(root, { withFileTypes: true }).catch(() => []);
  if (entries.length > MAX_ENTRIES) throw httpError(409, `This task's brainstorm folder holds over ${MAX_ENTRIES} items. Move older reviews out of it, then try again.`);
  const found: Found[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !FOLDER.test(entry.name)) continue;
    const rec = await readAnyRecord(ws, taskId, path.join(root, entry.name));
    if (rec) found.push(rec);
  }
  return found;
}

function newestFirst(found: Found[]): Found[] {
  return found.sort((x, y) => String(y.data['converted_at']).localeCompare(String(x.data['converted_at'])) || y.dir.localeCompare(x.dir));
}

/**
 * The current review: the newest round, unless it is closed. An older round is never current again: a newer one
 * replaced it, so closing the newer one leaves no current review.
 */
function currentOf(reviews: Found[]): Found | undefined {
  const newest = reviews[0];
  return newest && newest.data['status'] !== 'closed' ? newest : undefined;
}

async function summary(r: Resolved, f: Found): Promise<TeamReview> {
  const status = f.data['status'] as ReviewStatus;
  const current = r.deck ? await deckHash(r.ws, r.deck) : null;
  const sourceChanged = !!r.deck && current !== f.data['source_sha256'];
  const url = typeof f.data['artifact_url'] === 'string' && ARTIFACT_URL.test(f.data['artifact_url']) ? f.data['artifact_url'] : undefined;
  const text = (key: string) => typeof f.data[key] === 'string' && (f.data[key] as string).trim() ? f.data[key] as string : undefined;
  return {
    round: path.basename(f.dir),
    folder: path.relative(r.ws, f.dir).split(path.sep).join('/'),
    status,
    converted_at: String(f.data['converted_at'] ?? ''),
    ...(url ? { artifact_url: url } : {}),
    slides: typeof f.data['slides'] === 'number' ? f.data['slides'] : 0,
    not_converted: Array.isArray(f.data['not_converted']) ? (f.data['not_converted'] as unknown[]).filter((x): x is string => typeof x === 'string').slice(0, 100) : [],
    source_changed: sourceChanged,
    ready_for_feedback: status === 'open' && !!url && SLUG.test(text('artifact_slug') ?? '') && !!text('baseline_version'),
  };
}

/** Whether the deliverable can be opened for team review, and its current review. Reads only. */
export async function teamReviewState(taskId: string, deliverableId: string): Promise<TeamReviewState> {
  const r = await resolve(taskId, deliverableId);
  const current = currentOf(await reviewsOf(r));
  return { ...(r.unavailable ? { unavailable: r.unavailable } : {}), review: current ? await summary(r, current) : null };
}

/** One conversion at a time per deliverable. */
const running = new Map<string, Promise<unknown>>();

/**
 * Converts the deliverable's deck into a new review folder (or again into a review that was converted but not opened
 * yet), and returns the review. A review that is already open is returned as it is, with `already: true`.
 */
export async function openTeamReview(taskId: string, deliverableId: string, now = new Date()): Promise<{ review: TeamReview; already: boolean }> {
  const key = `${workspace.getWorkspacePath()}|${taskId}|${deliverableId}`;
  if (running.has(key)) throw httpError(409, 'This deck is being prepared already. Wait a moment and try again.');
  const job = convert(taskId, deliverableId, now);
  running.set(key, job);
  try {
    return await job;
  } finally {
    running.delete(key);
  }
}

async function convert(taskId: string, deliverableId: string, now: Date): Promise<{ review: TeamReview; already: boolean }> {
  const r = await resolve(taskId, deliverableId);
  if (r.unavailable || !r.deck) throw httpError(409, r.unavailable ?? 'The deck cannot be opened for team review.');
  await workspaceEntry(r.ws, r.deck);
  const { data: deck } = await readBounded(r.deck);
  const hash = sha256(deck);
  const current = currentOf(await reviewsOf(r));
  // An open review, or one prepared from this very deck and not opened yet, is used as it is: nothing is rewritten.
  if (current && (current.data['status'] === 'open' || (current.data['status'] === 'converted' && current.data['source_sha256'] === hash))) {
    return { review: await summary(r, current), already: current.data['status'] === 'open' };
  }

  const result = pptxToSlides(deck, { title: r.title, sourceName: path.basename(r.deck), now });
  if (!result.ok) throw httpError(422, result.problem);
  const { files, assets, report } = result.project;
  const recordText = record(r, hash, report, now);
  if (Buffer.byteLength(recordText) > MAX_RECORD_BYTES) throw httpError(422, 'The deck could not be converted: its report is too long.');

  const root = path.join(r.taskDir, 'brainstorm');
  await workspaceEntry(r.ws, root, true);
  await fsp.mkdir(root, { recursive: true });
  await workspaceEntry(r.ws, root);

  // A new folder for every conversion, claimed exclusively (mkdir fails when the name is taken, also by another
  // writer at the same moment). Nothing that exists is ever replaced or removed.
  const subject = reviewSubject(r.deck, deliverableId);
  const day = yymmdd(now);
  let target: string | undefined;
  for (let n = 1; n <= MAX_REVIEWS && !target; n++) {
    const candidate = path.join(root, n === 1 ? `${subject}_${day}` : `${subject}_${day}-${n}`);
    try {
      await fsp.mkdir(candidate);
      target = candidate;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    }
  }
  if (!target) throw httpError(409, 'This task has too many team reviews today.');

  try {
    const write = async (rel: string, content: string | Buffer) => {
      const file = path.join(target!, ...rel.split('/'));
      await fsp.mkdir(path.dirname(file), { recursive: true });
      await fsp.writeFile(file, content, { flag: 'wx' });
    };
    for (const [name, text] of files) await write(`conv/${name}`, text);
    for (const [name, bytes] of assets) await write(`conv/assets/${name}`, bytes);
    await write('conv/report.json', reportJson(report));
    await write('source/deck.pptx', deck);
    // Claude may have opened the earlier round meanwhile: then that one stays current and this one is dropped.
    const latest = currentOf(await reviewsOf(r));
    if (latest && latest.data['status'] === 'open') {
      await fsp.rm(target, { recursive: true, force: true }).catch(() => {});
      return { review: await summary(r, latest), already: true };
    }
    // The record goes last, complete or not at all: a folder without one is not a review.
    await atomicWrite(path.join(target, RECORD), recordText);
  } catch (err) {
    // Only this folder, which this call made a moment ago and nobody else can have claimed.
    await fsp.rm(target, { recursive: true, force: true }).catch(() => {});
    throw err;
  }
  const written = await readRecord(r, target);
  if (!written) throw httpError(500, 'The review was prepared but its record could not be read back.');
  return { review: await summary(r, written), already: false };
}

/** The deck's bytes, read from the opened file within the size limit, with that file's size and time. */
async function readBounded(file: string): Promise<{ data: Buffer; size: number; mtimeMs: number }> {
  const handle = await fsp.open(file, 'r');
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > MAX_DECK_BYTES) throw httpError(409, 'The deck is too large to open for team review.');
    const buffer = Buffer.alloc(stat.size);
    let read = 0;
    while (read < stat.size) {
      const { bytesRead } = await handle.read(buffer, read, stat.size - read, read);
      if (!bytesRead) break;
      read += bytesRead;
    }
    return { data: buffer.subarray(0, read), size: stat.size, mtimeMs: stat.mtimeMs };
  } finally {
    await handle.close();
  }
}

function record(r: Resolved, hash: string, report: SlidesReport, now: Date): string {
  const data: Record<string, unknown> = {
    type: 'team-review',
    task: r.taskId,
    deliverable: r.deliverableId,
    source: path.relative(r.ws, r.deck!).split(path.sep).join('/'),
    source_sha256: hash,
    converted_at: now.toISOString(),
    status: 'converted',
    slides: report.slides.length,
    images: report.images.length,
    not_converted: report.not_converted.slice(0, 20),
  };
  const body = [
    '# Team review',
    '',
    `The deck of ${r.deliverableId} was converted for a Claude Slides artifact. Claude Code opens it with`,
    `\`/gtd-brainstorm open ${r.taskId} ${r.deliverableId}\` and fills in \`artifact_url\`, \`artifact_slug\` and`,
    '`baseline_version` here, then sets `status: open`. Bringing feedback back sets `status: closed` when the round is done.',
    '',
    '- `source/deck.pptx`: the deck as converted (the baseline).',
    '- `conv/`: the artifact files, the pictures to upload (`conv/assets/`) and `conv/report.json`.',
    '',
  ].join('\n');
  return stringifyMarkdown(body, data);
}

/**
 * Every deliverable of an active task with a current team review, for the board: `{ task, deliverable, status }`.
 * Each record is read once; only deliverables still on the saved task count. Reads no deck.
 */
export async function activeTeamReviews(): Promise<{ task: string; deliverable: string; status: ReviewStatus }[]> {
  const ws = workspace.getWorkspacePath();
  const active = path.join(ws, 'tasks', 'active');
  if (!await workspaceEntry(ws, active).catch(() => null)) return [];
  const out: { task: string; deliverable: string; status: ReviewStatus }[] = [];
  for (const t of await fsp.readdir(active, { withFileTypes: true }).catch(() => [])) {
    if (!t.isDirectory() || !TASK_ID.test(t.name)) continue;
    const taskDir = path.join(active, t.name);
    const found = await taskReviews(ws, t.name, taskDir).catch(() => [] as Found[]);
    if (!found.length) continue;
    const task = await tasks.getTask(t.name).catch(() => null) as unknown as Record<string, unknown> | null;
    const onTask = new Set((Array.isArray(task?.['deliverables']) ? task!['deliverables'] as { id?: unknown }[] : []).map((d) => d?.id).filter((id): id is string => typeof id === 'string'));
    const byDeliverable = new Map<string, Found[]>();
    for (const f of found) {
      const id = f.data['deliverable'] as string;
      byDeliverable.set(id, [...(byDeliverable.get(id) ?? []), f]);
    }
    for (const [deliverable, rounds] of byDeliverable) {
      if (!onTask.has(deliverable)) continue;
      const current = currentOf(newestFirst(rounds));
      if (current) out.push({ task: t.name, deliverable, status: current.data['status'] as ReviewStatus });
    }
  }
  return out;
}
