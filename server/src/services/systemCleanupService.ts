import * as path from 'path';
import { part, said, type SaidPart } from '../i18n/said';
import * as fsp from 'fs/promises';
import { WorkspaceService } from './workspace';
import { TaskService } from './taskService';
import { ContextUpdateService, hasConfirmedRecord, type ContextUpdate } from './contextUpdateService';
import { parseMarkdown } from '../utils/markdown';
import { workspaceEntry } from '../utils/files';
import { atomicWrite } from '../utils/atomicWrite';
import { Schedule, ScheduleError, describeSchedule, localDate, nextOccurrences, occurrencesBetween, parseSchedule } from './routineSchedule';
import { isDone } from './taskStatus';
import { moveToTrash, trashDir, trashedAt } from './trash';
import { reserveIds } from './idReservations';
import { heldMeetings, ownFiles, retentionStart } from './meetingLibrary';
import { folderFiles, folderOf, foldersOfUpdate } from './meetingFolder';
import { gatherAccepted, heldTaskIds, isHeld, pendingCount, readLedger, recordGathered, startGathering } from './acceptedTasks';
import { categoryIds } from './contextCategories';

const workspaceService = new WorkspaceService();
const taskService = new TaskService();
const contextUpdateService = new ContextUpdateService();

/**
 * The built-in "System cleanup" job. It runs on the routine engine's triggers and lock (see
 * RoutineService), on its own schedule, and does two things:
 *
 * 1. Memory review: scans context notes and stakeholders for likely duplicates, stale and empty notes,
 *    and opens a context update tagged `origin: system-cleanup`, `kind: memory-review`. The analyze
 *    command turns it into proposals; nothing changes until the user approves them. With
 *    `memory_review.accepted_tasks` on, it also gathers the tasks the user accepted (acceptedTasks.ts).
 * 2. File cleanup: per content type, finished items older than a threshold are archived, moved to the
 *    trash or deleted. Every rule is off until the user turns it on, except Meetings: kept meeting text is moved to
 *    the trash 180 days after the meeting, and what it moved there is deleted for good 30 days later.
 *
 *   .situation-board/routines/system-cleanup.json         settings (missing: the defaults below)
 *   .situation-board/routines/system-cleanup-state.json   when it last checked and ran
 *
 * Defaults: weekly on Monday at 09:00, memory review on, the Meetings rule on, no other file is archived, trashed or
 * deleted. Meeting text is kept after review only once the user chose so (`meetings.keep_text`).
 */

export const SYSTEM_CLEANUP_ID = 'SYSTEM-CLEANUP';
export const SYSTEM_CLEANUP_TITLE = 'System cleanup';
/** The `origin` written into every context update this job opens. */
export const CLEANUP_ORIGIN = 'system-cleanup';
export const MEMORY_REVIEW_KIND = 'memory-review';

export const RULE_TYPES = ['completed_tasks', 'archived_tasks', 'context_updates', 'meetings', 'kaizen', 'trash'] as const;
export type RuleType = (typeof RULE_TYPES)[number];
export type CleanupAction = 'archive' | 'trash' | 'delete';

/** What each type may do. Only finished tasks can be archived; emptying the trash is always permanent. */
export const RULE_ACTIONS: Record<RuleType, CleanupAction[]> = {
  completed_tasks: ['archive', 'trash', 'delete'],
  archived_tasks: ['trash', 'delete'],
  context_updates: ['trash', 'delete'],
  meetings: ['trash', 'delete'],
  kaizen: ['trash', 'delete'],
  trash: ['delete'],
};

export interface CleanupRule { enabled: boolean; older_than_days: number; action: CleanupAction }

export interface CleanupSettings {
  enabled: boolean;
  schedule: Schedule;
  /**
   * `accepted_tasks`: the review also gathers the tasks the user accepted since this was turned on, with copies of
   * their files (confidential and restricted ones only counted). Off by default.
   */
  memory_review: { enabled: boolean; stale_after_days: number; accepted_tasks: boolean };
  rules: Record<RuleType, CleanupRule>;
  /** Tasks with this tag are never cleaned up. Empty: no tag protects a task. */
  keep_tag: string;
  /** A safety cap: one run never touches more than this many items. The rest wait for the next run. */
  max_items_per_run: number;
  /**
   * `keep_text`: meeting transcripts and notes stay after their update is reviewed (true), or go with the rest of the
   * materials as before (false). Null until the user chose, which counts as false: nothing is kept without asking.
   */
  meetings: { keep_text: boolean | null };
  /**
   * `keep_materials`: a context update the user creates starts with "Keep the original files" ticked, so its files
   * stay after it is done unless the user unticks it. Off by default: the files go when the update is done, as before.
   */
  context_updates: { keep_materials: boolean };
  updated_at: string | null;
}

/** How long the Meetings rule leaves a meeting it moved to the trash before deleting it for good. */
export const MEETING_TRASH_DAYS = 30;

export interface CleanupState {
  checked_at?: string;
  disabled?: boolean;
  last_run_at?: string;
  last_status?: 'ok' | 'error';
  last_message?: string;
  /** `last_message` by catalog parts, for the interface language. */
  last_said?: SaidPart[];
  last_context_update?: string;
}

export interface CleanupItem {
  type: RuleType;
  id: string;
  title: string;
  /** Workspace-relative path of the file or folder. */
  path: string;
  age_days: number;
  action: CleanupAction;
  /** A meeting in the trash, deleted for good now: `title` says so in English, `name` is its own title. */
  in_trash?: boolean;
  name?: string;
}

export interface CleanupPlan {
  items: CleanupItem[];
  /** Items per type that are old enough, before the per-run cap. */
  counts: Record<RuleType, number>;
  /** Items left for a later run because of the cap. */
  deferred: number;
}

export interface MemoryScan {
  notes: number;
  stakeholders: number;
  duplicates: { reason: string; paths: string[] }[];
  stale: { path: string; title: string; updated_at: string; age_days: number }[];
  thin: { path: string; title: string }[];
  unreadable: { path: string; reason: string }[];
}

export interface CleanupRunResult {
  status: 'ok' | 'error';
  message: string;
  /** `message` by catalog parts, for the interface language (see i18n/said.ts). */
  said?: SaidPart[];
  context_update?: string;
  cleaned: { type: RuleType; id: string; action: CleanupAction }[];
  /** False when it opened nothing, cleaned nothing and nothing failed. Such scheduled runs stay out of the history. */
  did_something: boolean;
}

export interface CleanupView {
  id: string;
  title: string;
  settings: CleanupSettings;
  summary: string;
  next_run_at: string | null;
  state: CleanupState;
  /** The memory review this job opened that is not done yet, if any. */
  open_review: string | null;
  defaults: CleanupSettings;
}

const DAY_MS = 86_400_000;
const MAX_ITEMS_LIMIT = 1000;
const MAX_NOTES_COMPARED = 1500;
const MAX_LISTED = 50;
/** Two notes sharing at least this share of their three-word phrases are reported as likely duplicates. */
const SIMILARITY = 0.6;
const TASK_ID = /^TASK-\d{4}-\d{4}$/;
const CU_ID = /^CU-\d{4}-\d{4}$/;

function httpError(status: number, message: string): Error {
  return Object.assign(new Error(message), { statusCode: status });
}

export function defaultSettings(): CleanupSettings {
  return {
    enabled: true,
    // 2026-01-05 is a Monday; a weekly schedule counts its weeks from there.
    schedule: parseSchedule({ frequency: 'weekly', interval: 1, weekdays: ['mon'], time: '09:00', starts_on: '2026-01-05' }),
    memory_review: { enabled: true, stale_after_days: 180, accepted_tasks: false },
    rules: {
      completed_tasks: { enabled: false, older_than_days: 30, action: 'archive' },
      archived_tasks: { enabled: false, older_than_days: 365, action: 'trash' },
      context_updates: { enabled: false, older_than_days: 90, action: 'trash' },
      meetings: { enabled: true, older_than_days: 180, action: 'trash' },
      kaizen: { enabled: false, older_than_days: 90, action: 'trash' },
      trash: { enabled: false, older_than_days: 30, action: 'delete' },
    },
    keep_tag: 'keep',
    max_items_per_run: 200,
    meetings: { keep_text: null },
    context_updates: { keep_materials: false },
    updated_at: null,
  };
}

function days(value: unknown, field: string, min: number, max: number): number {
  const n = typeof value === 'string' && value.trim() ? Number(value) : value;
  if (typeof n !== 'number' || !Number.isInteger(n) || n < min || n > max) throw httpError(400, `Invalid ${field}: use a whole number from ${min} to ${max}`);
  return n;
}

const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {});

/** Validates settings from a request or the file, filling anything missing from `base`. */
export function parseSettings(input: unknown, base: CleanupSettings = defaultSettings()): CleanupSettings {
  const o = obj(input);
  let schedule = base.schedule;
  if (o['schedule'] !== undefined) {
    try { schedule = parseSchedule(o['schedule']); } catch (err) {
      if (err instanceof ScheduleError) throw httpError(400, err.message);
      throw err;
    }
  }
  const mr = obj(o['memory_review']);
  const mt = obj(o['meetings']);
  const keepText = mt['keep_text'] === undefined ? base.meetings.keep_text : mt['keep_text'];
  if (keepText !== null && typeof keepText !== 'boolean') throw httpError(400, 'Invalid meetings.keep_text: use true, false or null');
  const cu = obj(o['context_updates']);
  const keepMaterials = cu['keep_materials'] === undefined ? base.context_updates.keep_materials : cu['keep_materials'];
  if (typeof keepMaterials !== 'boolean') throw httpError(400, 'Invalid context_updates.keep_materials: use true or false');
  const rulesIn = obj(o['rules']);
  const rules = {} as Record<RuleType, CleanupRule>;
  for (const type of RULE_TYPES) {
    const r = obj(rulesIn[type]);
    const b = base.rules[type];
    const action = r['action'] ?? b.action;
    if (!(RULE_ACTIONS[type] as unknown[]).includes(action)) throw httpError(400, `Invalid rules.${type}.action: use ${RULE_ACTIONS[type].join(' or ')}`);
    if (r['enabled'] !== undefined && typeof r['enabled'] !== 'boolean') throw httpError(400, `Invalid rules.${type}.enabled`);
    rules[type] = {
      enabled: r['enabled'] === undefined ? b.enabled : r['enabled'] as boolean,
      older_than_days: r['older_than_days'] === undefined ? b.older_than_days : days(r['older_than_days'], `rules.${type}.older_than_days`, 1, 3650),
      action: action as CleanupAction,
    };
  }
  const keepTag = o['keep_tag'] === undefined ? base.keep_tag : o['keep_tag'];
  if (typeof keepTag !== 'string' || (keepTag && !/^[\w-]{1,50}$/.test(keepTag))) throw httpError(400, 'Invalid keep_tag: letters, digits, - and _ only');
  for (const [k, v] of [['enabled', o['enabled']], ['memory_review.enabled', mr['enabled']], ['memory_review.accepted_tasks', mr['accepted_tasks']]] as const) {
    if (v !== undefined && typeof v !== 'boolean') throw httpError(400, `Invalid ${k}`);
  }
  return {
    enabled: o['enabled'] === undefined ? base.enabled : o['enabled'] as boolean,
    schedule,
    memory_review: {
      enabled: mr['enabled'] === undefined ? base.memory_review.enabled : mr['enabled'] as boolean,
      stale_after_days: mr['stale_after_days'] === undefined ? base.memory_review.stale_after_days : days(mr['stale_after_days'], 'memory_review.stale_after_days', 7, 3650),
      accepted_tasks: mr['accepted_tasks'] === undefined ? base.memory_review.accepted_tasks : mr['accepted_tasks'] as boolean,
    },
    rules,
    keep_tag: keepTag,
    max_items_per_run: o['max_items_per_run'] === undefined ? base.max_items_per_run : days(o['max_items_per_run'], 'max_items_per_run', 1, MAX_ITEMS_LIMIT),
    meetings: { keep_text: keepText as boolean | null },
    context_updates: { keep_materials: keepMaterials },
    updated_at: typeof o['updated_at'] === 'string' ? o['updated_at'] : base.updated_at,
  };
}

/** A date from frontmatter (YAML may already have turned it into a Date), or null. */
/**
 * When a Kaizen note was finished with, which starts its age: applied, rejected, or moved into a context update
 * (that update then has its own cleanup rule).
 */
function kaizenDoneAt(status: unknown, note: { applied_at?: unknown; rejected_at?: unknown; moved_at?: unknown }): unknown {
  return status === 'rejected' ? note.rejected_at : status === 'moved' ? note.moved_at : note.applied_at;
}

/** The finished Kaizen notes in kaizen/: applied or rejected before Kaizen moved to context updates, or moved. */
async function closedKaizenNotes(ws: string): Promise<{ filename: string; data: Record<string, unknown> }[]> {
  const dir = path.join(ws, 'kaizen');
  const entries = await fsp.readdir(dir, { withFileTypes: true }).catch(() => []);
  const notes: { filename: string; data: Record<string, unknown> }[] = [];
  for (const entry of entries) {
    // Dirent.isFile() is false for a symbolic link: a link is never cleaned up through here.
    if (!entry.isFile() || !entry.name.endsWith('.md')) continue;
    try {
      const data = obj(parseMarkdown(await fsp.readFile(path.join(dir, entry.name), 'utf-8')).data);
      if (['applied', 'rejected', 'moved'].includes(String(data['status']))) notes.push({ filename: entry.name, data });
    } catch {
      // An unreadable note is left alone.
    }
  }
  return notes;
}

function when(value: unknown): Date | null {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
  if (typeof value !== 'string' || !value) return null;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
}

/**
 * Whole days since `date`, or null when there is no usable date or it lies in the future.
 * An item without a trustworthy date is never cleaned up: guessing could remove fresh work.
 */
function ageDays(date: Date | null, now: Date): number | null {
  if (!date || date.getTime() > now.getTime()) return null;
  return Math.floor((now.getTime() - date.getTime()) / DAY_MS);
}

const rel = (ws: string, p: string) => path.relative(ws, p).split(path.sep).join('/');

async function isRealDir(p: string): Promise<boolean> {
  const st = await fsp.lstat(p).catch(() => null);
  return Boolean(st?.isDirectory());
}

function normalizeTitle(s: string): string {
  return s.toLowerCase().normalize('NFKD').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

/** The text of a note without comments, headings and Markdown punctuation. */
function plainText(body: string): string {
  return body.replace(/<!--[\s\S]*?-->/g, ' ').replace(/^#+.*$/gm, ' ').replace(/[*_`>#\-|[\]()]/g, ' ').replace(/\s+/g, ' ').trim();
}

function shingles(text: string): Set<string> {
  const words = normalizeTitle(text).split(' ').filter(Boolean);
  const out = new Set<string>();
  for (let i = 0; i + 2 < words.length; i++) out.add(`${words[i]} ${words[i + 1]} ${words[i + 2]}`);
  return out;
}

function jaccard(a: Set<string>, b: Set<string>): number {
  if (Math.min(a.size, b.size) / Math.max(a.size, b.size) < SIMILARITY) return 0;
  let shared = 0;
  const [small, large] = a.size < b.size ? [a, b] : [b, a];
  for (const s of small) if (large.has(s)) shared++;
  return shared / (a.size + b.size - shared || 1);
}

export class SystemCleanupService {
  private dir(): string {
    return path.join(workspaceService.getWorkspacePath(), '.situation-board', 'routines');
  }

  // ---- settings and state -----------------------------------------------------

  async readSettings(): Promise<CleanupSettings> {
    let raw: string;
    try { raw = await fsp.readFile(path.join(this.dir(), 'system-cleanup.json'), 'utf-8'); } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return defaultSettings();
      throw httpError(400, `The system cleanup settings cannot be read: ${(err as Error).message}`);
    }
    try {
      return parseSettings(JSON.parse(raw));
    } catch (err) {
      // A hand edit that does not validate must not silently fall back to the defaults and run with them.
      throw httpError(400, `The system cleanup settings cannot be read (.situation-board/routines/system-cleanup.json): ${(err as Error).message}`);
    }
  }

  async writeSettings(settings: CleanupSettings): Promise<void> {
    await fsp.mkdir(this.dir(), { recursive: true });
    await atomicWrite(path.join(this.dir(), 'system-cleanup.json'), JSON.stringify(settings, null, 2));
  }

  async readState(): Promise<CleanupState> {
    try {
      const parsed = JSON.parse(await fsp.readFile(path.join(this.dir(), 'system-cleanup-state.json'), 'utf-8')) as unknown;
      return obj(parsed) as CleanupState;
    } catch {
      return {};
    }
  }

  async writeState(state: CleanupState): Promise<void> {
    await fsp.mkdir(this.dir(), { recursive: true });
    await atomicWrite(path.join(this.dir(), 'system-cleanup-state.json'), JSON.stringify(state, null, 2));
  }

  async openReview(): Promise<string | null> {
    const updates = await contextUpdateService.list().catch(() => []);
    return updates.find((u) => u.origin === CLEANUP_ORIGIN && u.kind === MEMORY_REVIEW_KIND && u.status !== 'done')?.id ?? null;
  }

  async view(now = new Date()): Promise<CleanupView> {
    const [settings, state, open] = await Promise.all([this.readSettings(), this.readState(), this.openReview()]);
    const from = state.checked_at && Date.parse(state.checked_at) > now.getTime() ? new Date(state.checked_at) : now;
    const next = settings.enabled ? nextOccurrences(settings.schedule, from, 1)[0] : undefined;
    return {
      id: SYSTEM_CLEANUP_ID,
      title: SYSTEM_CLEANUP_TITLE,
      settings,
      summary: describeSchedule(settings.schedule),
      next_run_at: next ? next.toISOString() : null,
      state,
      open_review: open,
      defaults: defaultSettings(),
    };
  }

  /** Saves new settings. A changed schedule, or switching the job back on, starts counting from now. */
  async update(input: unknown, now = new Date()): Promise<CleanupView> {
    const current = await this.readSettings().catch(() => defaultSettings());
    const next = parseSettings(input, current);
    next.updated_at = now.toISOString();
    // Turned on: tasks accepted from now on are gathered, not the whole history.
    if (next.memory_review.accepted_tasks && !current.memory_review.accepted_tasks) await startGathering(workspaceService.getWorkspacePath(), now);
    await this.writeSettings(next);
    if (JSON.stringify(next.schedule) !== JSON.stringify(current.schedule) || next.enabled !== current.enabled) {
      await this.writeState({ ...await this.readState(), checked_at: now.toISOString(), disabled: !next.enabled });
    }
    return this.view(now);
  }

  // ---- scheduling ---------------------------------------------------------------

  /**
   * Runs the job when an occurrence fell between the last check and now. Missed weeks are not caught up
   * one by one: one run covers them, because it looks at the whole workspace as it is now.
   * The caller holds the routine lock.
   */
  async runIfDue(now: Date): Promise<CleanupRunResult | null> {
    const settings = await this.readSettings();
    const state = await this.readState();
    if (!settings.enabled) {
      if (!state.disabled) await this.writeState({ ...state, disabled: true, checked_at: now.toISOString() });
      return null;
    }
    const checked = Date.parse(state.checked_at ?? '');
    if (state.disabled || !Number.isFinite(checked)) {
      // First check, or switched back on: start counting from now, nothing is "missed".
      await this.writeState({ ...state, disabled: false, checked_at: now.toISOString() });
      return null;
    }
    if (occurrencesBetween(settings.schedule, new Date(checked), now).length === 0) return null;
    const result = await this.run(settings, now);
    // Advanced even after an error: retrying every minute would repeat the same failure. Run now retries.
    await this.writeState({ ...state, checked_at: now.toISOString(), ...this.stateFor(result, now) });
    return result;
  }

  /** Runs straight away, whatever the schedule says. The caller holds the routine lock. */
  async runNow(now: Date): Promise<CleanupRunResult> {
    const settings = await this.readSettings();
    const result = await this.run(settings, now);
    await this.writeState({ ...await this.readState(), ...this.stateFor(result, now) });
    return result;
  }

  private stateFor(result: CleanupRunResult, now: Date): CleanupState {
    return {
      last_run_at: now.toISOString(),
      last_status: result.status,
      last_message: result.message,
      last_said: result.said ?? [],
      ...(result.context_update ? { last_context_update: result.context_update } : {}),
    };
  }

  private async run(settings: CleanupSettings, now: Date): Promise<CleanupRunResult> {
    const parts: SaidPart[] = [];
    let status: 'ok' | 'error' = 'ok';
    let contextUpdate: string | undefined;

    if (settings.memory_review.enabled) {
      try {
        const review = await this.openMemoryReview(settings, now);
        contextUpdate = review.id;
        parts.push(...review.said);
      } catch (err) {
        status = 'error';
        parts.push(part('server.cleanup.reviewFailed', { reason: (err as Error).message }));
      }
    }

    const cleaned: CleanupRunResult['cleaned'] = [];
    const anyRule = RULE_TYPES.some((t) => settings.rules[t].enabled);
    if (anyRule) {
      const failures: string[] = [];
      // An unreadable task root is a failed run. Do not proceed with a partial plan or report an empty workspace.
      const plan = await this.plan(settings, now).catch((err: Error) => {
        failures.push(err.message);
        return null;
      });
      for (const item of plan?.items ?? []) {
        try {
          if (await this.execute(item, settings, now)) cleaned.push({ type: item.type, id: item.id, action: item.action });
        } catch (err) {
          failures.push(`${item.id}: ${(err as Error).message}`);
        }
      }
      if (plan) parts.push(...(cleaned.length ? describeCleaned(cleaned) : [part('server.cleanup.nothingOld')]));
      if (plan?.deferred) parts.push(part('server.cleanup.deferred', { left: plan.deferred, max: settings.max_items_per_run }));
      if (failures.length) {
        status = 'error';
        parts.push(part('server.cleanup.failures', { count: failures.length, list: `${failures.slice(0, 3).join('; ')}${failures.length > 3 ? '...' : ''}` }));
      }
    }
    if (!settings.memory_review.enabled && !anyRule) parts.push(part('server.cleanup.nothingToDo'));
    return {
      status, ...said(...parts), ...(contextUpdate ? { context_update: contextUpdate } : {}), cleaned: cleaned.slice(0, 100),
      did_something: Boolean(contextUpdate) || cleaned.length > 0 || status === 'error',
    };
  }

  // ---- file cleanup ---------------------------------------------------------------

  /** What a run would clean up now, oldest first. Nothing is changed. */
  async plan(settings: CleanupSettings, now = new Date()): Promise<CleanupPlan> {
    const ws = workspaceService.getWorkspacePath();
    const found: CleanupItem[] = [];
    const counts = Object.fromEntries(RULE_TYPES.map((t) => [t, 0])) as Record<RuleType, number>;
    const add = (type: RuleType, id: string, title: string, p: string, age: number | null) => {
      const rule = settings.rules[type];
      if (age === null || age < rule.older_than_days) return;
      counts[type]++;
      found.push({ type, id, title, path: rel(ws, p), age_days: age, action: rule.action });
    };
    const kept = (tags: unknown) => Boolean(settings.keep_tag) && Array.isArray(tags) && tags.includes(settings.keep_tag);
    // Accepted tasks not gathered yet stay where they are until a memory review has their copies.
    const held = gathering(settings) && (settings.rules.completed_tasks.enabled || settings.rules.archived_tasks.enabled)
      ? await heldTaskIds(ws) : new Set<string>();

    if (settings.rules.completed_tasks.enabled) {
      for (const t of await taskService.listTasks()) {
        if (!TASK_ID.test(t.id) || !isDone(t.status) || kept(t.tags) || held.has(t.id)) continue;
        add('completed_tasks', t.id, t.title, path.join(ws, 'tasks', 'active', t.id), ageDays(when(t.done_date) ?? when(t.updated_at), now));
      }
    }
    if (settings.rules.archived_tasks.enabled) {
      for (const t of await taskService.listArchivedTasks()) {
        if (!TASK_ID.test(t.id) || kept(t.tags) || held.has(t.id)) continue;
        // updated_at is stamped when the task is archived: the clock starts when it was filed away.
        add('archived_tasks', t.id, t.title, path.join(ws, 'tasks', 'archive', t.id), ageDays(when(t.updated_at) ?? when(t.done_date), now));
      }
    }
    if (settings.rules.context_updates.enabled) {
      for (const u of await contextUpdateService.list().catch(() => [])) {
        // Only finished ones. Kept materials are the user's explicit choice; pending removals still need the record,
        // and a confirmed meeting record is the reviewed account of a meeting, kept whatever its age.
        if (!CU_ID.test(u.id) || u.status !== 'done' || u.keep_materials) continue;
        if (u.meeting_records.some((r) => r.confirmation === 'confirmed')) continue;
        if (u.proposals.some((p) => p.action === 'remove' && p.decision === 'accepted' && !p.outcome)) continue;
        // Meetings are removed one by one by their own rule; the update holding them waits until they are gone.
        if (await holdsMeetingText(ws, u.id, u.keep_meeting_text, u.deleted_meetings)) continue;
        add('context_updates', u.id, u.title, path.join(ws, 'context-updates', u.id), ageDays(when(u.applied_at) ?? when(u.updated_at), now));
      }
    }
    if (settings.rules.meetings.enabled) {
      for (const u of await contextUpdateService.list().catch(() => [])) {
        const materials = path.join(ws, 'context-updates', u.id, 'materials');
        const gone = new Set(u.deleted_meetings.map((d) => d.meeting));
        for (const m of heldMeetings(u)) {
          if (!meetingsRuleCovers(u, m)) continue;
          const deleted = u.deleted_meetings.find((d) => d.meeting === m.key);
          if (deleted) {
            // Moved to the trash by this rule or by the user: deleted for good once it has been there long enough.
            if (deleted.trash) {
              const age = ageDays(trashedAt(deleted.trash), now);
              if (age !== null && age >= MEETING_TRASH_DAYS) {
                counts.meetings++;
                found.push({ type: 'meetings', id: m.id, title: `${m.title} (in the trash)`, in_trash: true, name: m.title, path: rel(ws, materials), age_days: age, action: 'delete' });
              }
            }
            continue;
          }
          // Materials kept as a whole are the user's explicit choice, like a kept meeting.
          if (u.kept_meetings.includes(m.key) || u.keep_materials) continue;
          let present = false;
          const folder = await folderOf(ws, u, m);
          if (folder?.state === 'ok') present = (await folderFiles(folder)).size > 0;
          else for (const f of ownFiles(u, m.key, gone)) if (await fsp.lstat(path.join(materials, f)).then((st) => st.isFile(), () => false)) present = true;
          if (!present) continue;
          add('meetings', m.id, m.title, materials, ageDays(when(`${retentionStart(m, u)}T00:00:00`), now));
        }
      }
    }
    if (settings.rules.kaizen.enabled) {
      for (const { filename, data } of await closedKaizenNotes(ws)) {
        add('kaizen', typeof data['id'] === 'string' && data['id'] ? data['id'] : filename, typeof data['title'] === 'string' ? data['title'] : '',
          path.join(ws, 'kaizen', filename), ageDays(when(kaizenDoneAt(data['status'], data)), now));
      }
    }
    if (settings.rules.trash.enabled) {
      const dir = trashDir(ws);
      // Every update must be read to know which entries are a deleted meeting's: while one cannot be, none of those goes.
      const all = await contextUpdateService.listStrict().catch(() => null);
      const owned = all && !all.unreadable.length ? meetingTrashOwners(all.updates) : null;
      for (const name of await fsp.readdir(dir).catch(() => [] as string[])) {
        if (owned === null && MEETING_TRASH_NAME.test(name)) continue;
        const owner = owned?.get(name);
        if (owner) {
          // A deleted meeting's text: its update still offers Restore. It leaves the trash only through its meeting, so the
          // update knows, never before the meeting's own time in the trash, and once: the Meetings rule plans it when on.
          if (owner.plannedByMeetings && settings.rules.meetings.enabled) continue;
          const age = ownedTrashAge(name, settings, now);
          if (owner.update.status !== 'done' || age === null) continue;
          counts.trash++;
          found.push({ type: 'trash', id: name, title: `${owner.title} (in the trash)`, path: rel(ws, path.join(dir, name)), age_days: age, action: 'delete' });
          continue;
        }
        // Only entries this app named: anything else in the folder was put there by someone else.
        add('trash', name, name.replace(/^\d{4}-\d{2}-\d{2}T[\d-]+Z-[0-9a-f-]{36}-/, ''), path.join(dir, name), ageDays(trashedAt(name), now));
      }
    }

    found.sort((a, b) => b.age_days - a.age_days);
    const items = found.slice(0, settings.max_items_per_run);
    return { items, counts, deferred: found.length - items.length };
  }

  /**
   * Cleans up one item after checking again that it still qualifies: the plan may be a few seconds old,
   * and the user or an agent may have reopened a task in the meantime. Returns false when it no longer does.
   */
  private async execute(item: CleanupItem, settings: CleanupSettings, now: Date): Promise<boolean> {
    if (item.type === 'meetings') return this.executeMeeting(item, settings, now);
    if (item.type === 'trash') {
      const name = path.posix.basename(item.path);
      // Only an entry named like a meeting's can be one: the others never need the updates read.
      if (MEETING_TRASH_NAME.test(name)) {
        const all = await contextUpdateService.listStrict().catch(() => null);
        if (!all || all.unreadable.length) return false;
        const owner = meetingTrashOwners(all.updates).get(name);
        // A deleted meeting's text goes through its meeting, which settles its update: never removed behind its back.
        if (owner) {
          if (owner.update.status !== 'done' || ownedTrashAge(name, settings, now) === null) return false;
          return (await purgeIfStill(owner.update.id, owner.key, name)) === 'deleted';
        }
      }
    }
    // A task is checked and archived, trashed or deleted under its own lock: a reopen or a change request that comes in
    // meanwhile is either done first (and seen by the check) or waits until the task is gone.
    if (item.type === 'completed_tasks' || item.type === 'archived_tasks') {
      // A task an assistant was asked to work on from the dashboard (#585) is left alone until the user resumes editing.
      return taskService.underTaskLock(item.id, (ops) => ops.owned ? Promise.resolve(false) : this.executeItem(item, settings, now, ops.archive));
    }
    return this.executeItem(item, settings, now, null);
  }

  private async executeItem(item: CleanupItem, settings: CleanupSettings, now: Date, archive: (() => Promise<void>) | null): Promise<boolean> {
    const ws = workspaceService.getWorkspacePath();
    const full = path.join(ws, ...item.path.split('/'));
    await workspaceEntry(ws, full, true);
    const st = await fsp.lstat(full).catch(() => null);
    if (!st) return false;
    // Never follow a link out of the workspace, and never remove what it points at.
    if (st.isSymbolicLink()) throw new Error('is a symbolic link; left alone');

    const oldEnough = (date: Date | null) => {
      const age = ageDays(date, now);
      return age !== null && age >= settings.rules[item.type].older_than_days;
    };
    if (item.type === 'completed_tasks' || item.type === 'archived_tasks') {
      if (!st.isDirectory()) return false;
      await workspaceEntry(ws, path.join(full, 'task.md'), true);
      const raw = await fsp.readFile(path.join(full, 'task.md'), 'utf-8').catch(() => null);
      if (raw === null) return false;
      const data = obj(parseMarkdown(raw).data);
      if (item.type === 'completed_tasks' && !isDone(String(data['status'] ?? ''))) return false;
      if (settings.keep_tag && Array.isArray(data['tags']) && data['tags'].includes(settings.keep_tag)) return false;
      if (gathering(settings)) {
        const { ledger, broken } = await readLedger(ws);
        if (await isHeld(ws, item.id, data, ledger, broken)) return false;
      }
      const date = item.type === 'completed_tasks'
        ? when(data['done_date']) ?? when(data['updated_at'])
        : when(data['updated_at']) ?? when(data['done_date']);
      if (!oldEnough(date)) return false;
      if (item.action === 'archive') {
        await workspaceEntry(ws, path.join(ws, 'tasks', 'archive'), true);
        if (!archive) return false;
        await archive();
        return true;
      }
    }
    if (item.type === 'context_updates') {
      if (!(await isRealDir(full))) return false;
      const file = await workspaceEntry(ws, path.join(full, 'update.md'), true);
      const raw = await fsp.readFile(file, 'utf-8').catch(() => null);
      if (raw === null) return false;
      const u = obj(parseMarkdown(raw).data);
      if (u['status'] !== 'done' || u['keep_materials'] === true) return false;
      if (!oldEnough(when(u['applied_at']) ?? when(u['updated_at']))) return false;
      if (Array.isArray(u['proposals']) && u['proposals'].some((entry) => {
        const p = obj(entry);
        return p['action'] === 'remove' && p['decision'] === 'accepted' && !p['outcome'];
      })) return false;
      if (hasConfirmedRecord(u['meeting_records'])) return false;
      if (await holdsMeetingText(ws, item.id, u['keep_meeting_text'] === true, Array.isArray(u['deleted_meetings']) ? u['deleted_meetings'].map(obj) : [])) return false;
    }

    if (item.type === 'kaizen') {
      if (!st.isFile()) return false;
      const data = obj(parseMarkdown(await fsp.readFile(full, 'utf-8')).data);
      if (data['status'] !== 'applied' && data['status'] !== 'rejected' && data['status'] !== 'moved') return false;
      if (!oldEnough(when(kaizenDoneAt(data['status'], data)))) return false;
    }
    if (item.type === 'trash' && !oldEnough(trashedAt(path.basename(full)))) return false;

    // The id stays taken, so a new task or update never inherits links that pointed at this one.
    if (item.type === 'completed_tasks' || item.type === 'archived_tasks' || item.type === 'context_updates') await reserveIds([item.id]);
    // Its meetings' folders are empty by now (checked above); they go with it, so none is left that no update lists.
    if (item.type === 'context_updates') {
      for (const f of await foldersOfUpdate(ws, item.id)) {
        if (item.action === 'trash') await moveToTrash(ws, await workspaceEntry(ws, f.dir), now);
        else await fsp.rm(await workspaceEntry(ws, f.dir), { recursive: true, force: true });
      }
    }
    if (item.action === 'trash' && item.type !== 'trash') {
      await moveToTrash(ws, full, now);
    } else {
      await fsp.rm(full, { recursive: true, force: true });
    }
    return true;
  }

  /**
   * One meeting, checked again as it is now: its text moved to the trash (and deleted for good with the delete action),
   * or deleted for good after MEETING_TRASH_DAYS in the trash. A meeting kept or restored meanwhile is left alone.
   */
  private async executeMeeting(item: CleanupItem, settings: CleanupSettings, now: Date): Promise<boolean> {
    const updateId = item.path.split('/')[1] ?? '';
    if (!CU_ID.test(updateId)) return false;
    // Only its own update is read again, not every update.
    const u = await contextUpdateService.peek(updateId);
    const m = u ? heldMeetings(u).find((x) => x.id === item.id) : undefined;
    if (!u || !m || !meetingsRuleCovers(u, m)) return false;
    const deleted = u.deleted_meetings.find((d) => d.meeting === m.key);
    if (deleted) {
      const age = deleted.trash ? ageDays(trashedAt(deleted.trash), now) : null;
      if (!deleted.trash || age === null || age < MEETING_TRASH_DAYS) return false;
      return (await purgeIfStill(u.id, m.key, deleted.trash)) === 'deleted';
    }
    if (u.kept_meetings.includes(m.key) || u.keep_materials) return false;
    const age = ageDays(when(`${retentionStart(m, u)}T00:00:00`), now);
    if (age === null || age < settings.rules.meetings.older_than_days) return false;
    try {
      await contextUpdateService.trashMeeting(u.id, m.key, 'system-cleanup', now);
    } catch (err) {
      // Nothing left to move (removed by hand meanwhile): not an error, just nothing done.
      if ((err as { statusCode?: number }).statusCode === 409) return false;
      throw err;
    }
    if (item.action === 'delete') {
      const entry = (await contextUpdateService.peek(u.id))?.deleted_meetings.find((d) => d.meeting === m.key)?.trash;
      if (entry) await purgeIfStill(u.id, m.key, entry);
    }
    return true;
  }

  // ---- memory review -----------------------------------------------------------------

  private async openMemoryReview(settings: CleanupSettings, now: Date): Promise<{ id?: string; said: SaidPart[] }> {
    const ws = workspaceService.getWorkspacePath();
    const withTasks = gathering(settings);
    // Switched on by hand in the settings file: start from now, like the switch in the dashboard.
    if (withTasks) {
      const { ledger, broken } = await readLedger(ws);
      if (!broken && ledger.since === null) await startGathering(ws, now);
    }
    const open = await this.openReview();
    // One review at a time: a backlog of unread reviews helps nobody. Accepted tasks are not marked, so they wait.
    if (open) {
      const waiting = withTasks ? await pendingCount(ws) : 0;
      const tasksNote = waiting === null ? part('server.cleanup.ledgerBroken') : waiting ? part('server.cleanup.tasksWait', { count: waiting }) : null;
      return { said: [part('server.cleanup.reviewOpen', { update: open }), ...(tasksNote ? [tasksNote] : [])] };
    }
    const scan = await this.scanMemory(settings, now);
    const date = localDate(now);
    const tasks = withTasks ? await gatherAccepted(ws, now, date) : null;
    if (scan.notes + scan.stakeholders === 0 && !tasks?.gathered) return { said: [part('server.cleanup.noMemory')] };
    const update = await contextUpdateService.create({
      title: `Memory review ${date}`,
      source_date: date,
      notes: memoryBrief(settings, tasks !== null),
      text: scanReport(scan, settings, date),
    }, { origin: CLEANUP_ORIGIN, kind: MEMORY_REVIEW_KIND, textName: 'memory-scan.md', ...(tasks ? { files: tasks.files } : {}) });
    // Marked only now that the copies are saved: a failure before this gathers them again next time, never loses them.
    if (tasks) await recordGathered(ws, tasks, update.id);
    const found = scan.duplicates.length + scan.stale.length + scan.thin.length;
    return {
      id: update.id,
      said: [
        part('server.cleanup.reviewStarted', { update: update.id, notes: scan.notes, stakeholders: scan.stakeholders, count: found }),
        ...(tasks ? [describeGathered(tasks)] : []),
        part('server.cleanup.runAnalyze'),
      ],
    };
  }

  /** A quick, mechanical look at the memory. A starting point for the agent, not a verdict. */
  async scanMemory(settings: CleanupSettings, now = new Date()): Promise<MemoryScan> {
    const ws = workspaceService.getWorkspacePath();
    const scan: MemoryScan = { notes: 0, stakeholders: 0, duplicates: [], stale: [], thin: [], unreadable: [] };
    const notes: { path: string; title: string; text: string }[] = [];

    for (const category of await categoryIds(ws)) {
      const dir = path.join(ws, 'context', category);
      for (const entry of await fsp.readdir(dir, { withFileTypes: true }).catch(() => [])) {
        if (!entry.isDirectory()) continue;
        const file = path.join(dir, entry.name, 'note.md');
        const raw = await fsp.readFile(file, 'utf-8').catch(() => null);
        if (raw === null) continue;
        const relPath = rel(ws, file);
        let parsed: ReturnType<typeof parseMarkdown>;
        try { parsed = parseMarkdown(raw); } catch (err) {
          scan.unreadable.push({ path: relPath, reason: (err as Error).message.split('\n')[0] ?? 'cannot be parsed' });
          continue;
        }
        const data = obj(parsed.data);
        const content = parsed.content;
        scan.notes++;
        const title = typeof data['title'] === 'string' && data['title'] ? data['title'] : entry.name;
        const text = plainText(content);
        notes.push({ path: relPath, title, text });
        if (text.length < 40) scan.thin.push({ path: relPath, title });
        const updated = when(data['updated_at']) ?? when(data['created_at']);
        const age = ageDays(updated, now);
        if (age !== null && age >= settings.memory_review.stale_after_days) {
          scan.stale.push({ path: relPath, title, updated_at: updated!.toISOString().slice(0, 10), age_days: age });
        }
      }
    }

    // Same title in two places.
    const byTitle = new Map<string, string[]>();
    for (const n of notes) {
      const key = normalizeTitle(n.title);
      if (key) byTitle.set(key, [...byTitle.get(key) ?? [], n.path]);
    }
    for (const paths of byTitle.values()) if (paths.length > 1) scan.duplicates.push({ reason: 'Same title', paths });

    // Mostly the same text under different titles.
    const compared = notes.slice(0, MAX_NOTES_COMPARED).map((n) => ({ ...n, sh: shingles(n.text) })).filter((n) => n.sh.size >= 20);
    const reported = new Set(scan.duplicates.flatMap((d) => d.paths.length === 2 ? [d.paths.slice().sort().join('|')] : []));
    let yieldAt = Date.now() + 8;
    for (let i = 0; i < compared.length; i++) {
      for (let j = i + 1; j < compared.length; j++) {
        // The bounded pairwise scan can still take seconds. Let HTTP, SSE and lock
        // heartbeats run while reviewing a large library.
        if (Date.now() >= yieldAt) {
          await new Promise<void>((resolve) => setImmediate(resolve));
          yieldAt = Date.now() + 8;
        }
        const key = [compared[i]!.path, compared[j]!.path].sort().join('|');
        if (reported.has(key)) continue;
        const score = jaccard(compared[i]!.sh, compared[j]!.sh);
        if (score >= SIMILARITY) {
          scan.duplicates.push({ reason: `About ${Math.round(score * 100)}% of the text is the same`, paths: [compared[i]!.path, compared[j]!.path] });
          reported.add(key);
        }
      }
    }

    // Two stakeholder files for one person or group.
    for (const folder of ['people', 'groups']) {
      const byName = new Map<string, string[]>();
      const dir = path.join(ws, 'stakeholders', folder);
      for (const name of await fsp.readdir(dir).catch(() => [] as string[])) {
        if (!name.endsWith('.md')) continue;
        const raw = await fsp.readFile(path.join(dir, name), 'utf-8').catch(() => null);
        if (raw === null) continue;
        try {
          const data = obj(parseMarkdown(raw).data);
          scan.stakeholders++;
          const key = normalizeTitle(String(data['name'] ?? ''));
          if (key) byName.set(key, [...byName.get(key) ?? [], `stakeholders/${folder}/${name}`]);
        } catch (err) {
          scan.unreadable.push({ path: `stakeholders/${folder}/${name}`, reason: (err as Error).message.split('\n')[0] ?? 'cannot be parsed' });
        }
      }
      for (const paths of byName.values()) if (paths.length > 1) scan.duplicates.push({ reason: 'Same name', paths });
    }

    scan.stale.sort((a, b) => b.age_days - a.age_days);
    return scan;
  }
}

/** Whether the Meetings rule looks after this meeting of this update at all: the one test both rules share. */
function meetingsRuleCovers(u: ContextUpdate, m: { key: string }): boolean {
  return CU_ID.test(u.id) && u.status === 'done' && Boolean(m.key);
}

/**
 * A trash entry name a deleted meeting's text can have: its folder (`MQ-…`, `CU-…-M-nn`) or its files of an update
 * (`CU-…-MQ-…`, `CU-…-M-nn`). Only these can belong to a meeting; any other entry is plain trash.
 */
const MEETING_TRASH_NAME = /-(?:CU-\d{4}-\d{4}-)?(?:MQ-\d{4}-\d{4}|M-\d{2,3})$/;

/**
 * Deletes a meeting's trash entry for good if it is still exactly `entry`. A meeting restored meanwhile (or restored and
 * deleted again) is `skipped`; one whose move had not finished is `restored`. Neither counts as cleaned up.
 */
async function purgeIfStill(updateId: string, key: string, entry: string): Promise<'deleted' | 'restored' | 'skipped'> {
  try {
    return await contextUpdateService.purgeMeetingEntry(updateId, key, entry);
  } catch (err) {
    if ((err as { statusCode?: number }).statusCode === 404) return 'skipped';
    throw err;
  }
}

/**
 * The trash entries that hold a deleted meeting's text, by entry name: the update that lists it in `deleted_meetings`,
 * the meeting's key there and a title to show. `plannedByMeetings`: the Meetings rule finds it too (a done update that
 * still holds that meeting), so the Trash rule leaves it to that rule while it is on.
 */
function meetingTrashOwners(updates: ContextUpdate[]): Map<string, { update: ContextUpdate; key: string; title: string; plannedByMeetings: boolean }> {
  const owners = new Map<string, { update: ContextUpdate; key: string; title: string; plannedByMeetings: boolean }>();
  for (const u of updates) {
    for (const d of u.deleted_meetings) {
      if (!d.trash) continue;
      const m = heldMeetings(u).find((x) => x.key === d.meeting);
      owners.set(d.trash, { update: u, key: d.meeting, title: m?.title || d.meeting, plannedByMeetings: Boolean(m && meetingsRuleCovers(u, m)) });
    }
  }
  return owners;
}

/**
 * How long a deleted meeting's trash entry has been there, once the Trash rule may delete it for good: after the Trash
 * rule's own days, and never before MEETING_TRASH_DAYS, the time the Meetings page promises it can be restored. Null before.
 */
function ownedTrashAge(name: string, settings: CleanupSettings, now: Date): number | null {
  const age = ageDays(trashedAt(name), now);
  return age !== null && age >= Math.max(MEETING_TRASH_DAYS, settings.rules.trash.older_than_days) ? age : null;
}

/**
 * Whether a finished update still holds meeting text the Meetings rule looks after: kept text in its materials, or a
 * deleted meeting still in the trash (restoring it needs the update).
 */
async function holdsMeetingText(ws: string, id: string, keepText: boolean, deleted: { trash?: unknown }[]): Promise<boolean> {
  if (deleted.some((d) => typeof d.trash === 'string' && d.trash)) return true;
  if (!keepText) return false;
  // A meeting's own folder with text still in it: the Meetings rule removes it first.
  if ((await foldersOfUpdate(ws, id)).some((f) => f.hasText)) return true;
  const entries = await fsp.readdir(path.join(ws, 'context-updates', id, 'materials')).catch(() => [] as string[]);
  return entries.length > 0;
}

/** Accepted tasks are gathered only while the memory review, which carries them, is on. */
function gathering(settings: CleanupSettings): boolean {
  return settings.memory_review.enabled && settings.memory_review.accepted_tasks;
}

function describeGathered(g: { gathered: number; leftOut: number; waiting: number }): SaidPart {
  const values = { count: g.gathered, left: g.leftOut, waiting: g.waiting };
  return part(g.leftOut && g.waiting ? 'server.cleanup.gatheredBoth' : g.leftOut ? 'server.cleanup.gatheredLeftOut' : g.waiting ? 'server.cleanup.gatheredWaiting' : 'server.cleanup.gathered', values);
}

/** "Cleaned up 3 items: 2 archived, 1 deleted.": the actions taken, in the order first met, each with its own count. */
function describeCleaned(cleaned: CleanupRunResult['cleaned']): SaidPart[] {
  const by = new Map<CleanupAction, number>();
  for (const c of cleaned) by.set(c.action, (by.get(c.action) ?? 0) + 1);
  const keys = {
    archive: ['server.cleanup.archived', 'server.cleanup.archivedLast'],
    trash: ['server.cleanup.trashed', 'server.cleanup.trashedLast'],
    delete: ['server.cleanup.deleted', 'server.cleanup.deletedLast'],
  } as const;
  const actions = [...by];
  return [
    part('server.cleanup.cleanedHead', { count: cleaned.length }),
    ...actions.map(([action, count], i) => part(keys[action][i === actions.length - 1 ? 1 : 0], { count })),
  ];
}

/** The body of the update: what the analyze command should do with it. */
function memoryBrief(settings: CleanupSettings, withTasks = false): string {
  const tasks = withTasks ? [
    '',
    'materials/accepted-tasks.md lists the tasks the user accepted since the last review, with copies of their files.',
    'Also propose what that work changed in `context/` or `stakeholders/`: a decision taken, a new owner, a date that',
    'moved, a fact no longer true. Deliverables are claims written for an audience, not facts: check each against the',
    'context, skip placeholders and estimates, cite the file a proposal rests on, and keep what the files state apart',
    'from what you infer. Tasks marked confidential or restricted were left out; do not look for them.',
    '',
  ] : [];
  return [
    withTasks
      ? 'Opened by the weekly **System cleanup** job, not imported by you. It looks at the memory that is already in the\nworkspace, and at the work the user accepted since the last review.'
      : 'Opened by the weekly **System cleanup** job, not imported by you. There is no new material:\nthis review looks at the memory that is already in the workspace.',
    '',
    'Review the whole context library and the stakeholder files, and propose only changes that make the',
    'memory more accurate and easier to use: merge duplicates, move a fact to the note where it belongs,',
    `remove what is obsolete or no longer useful, and flag notes not updated in ${settings.memory_review.stale_after_days} days or more that may be out of date.`,
    '',
    'materials/memory-scan.md lists what a quick mechanical scan found. It is a starting point, not a verdict.',
    ...tasks,
    'Nothing changes until you approve the proposals.',
  ].join('\n');
}

function scanReport(scan: MemoryScan, settings: CleanupSettings, date: string): string {
  const lines = [
    `# Memory scan, ${date}`,
    '',
    `Scanned ${scan.notes} context notes and ${scan.stakeholders} stakeholder files. Candidates only: confirm each one against the files before proposing anything.`,
    '',
    '## Possible duplicates',
    '',
  ];
  if (scan.duplicates.length === 0) lines.push('None found by title, name or text.');
  for (const d of scan.duplicates.slice(0, MAX_LISTED)) lines.push(`- ${d.reason}: ${d.paths.map((p) => `\`${p}\``).join(', ')}`);
  lines.push('', `## Not updated in ${settings.memory_review.stale_after_days} days or more`, '');
  if (scan.stale.length === 0) lines.push('None.');
  for (const s of scan.stale.slice(0, MAX_LISTED)) lines.push(`- \`${s.path}\` (${s.title}): last updated ${s.updated_at}, ${s.age_days} days ago`);
  lines.push('', '## Empty or nearly empty', '');
  if (scan.thin.length === 0) lines.push('None.');
  for (const t of scan.thin.slice(0, MAX_LISTED)) lines.push(`- \`${t.path}\` (${t.title})`);
  if (scan.unreadable.length) {
    lines.push('', '## Could not be read', '');
    for (const u of scan.unreadable.slice(0, MAX_LISTED)) lines.push(`- \`${u.path}\`: ${u.reason}`);
  }
  const more = [scan.duplicates, scan.stale, scan.thin].some((l) => l.length > MAX_LISTED);
  if (more) lines.push('', `Lists are cut at ${MAX_LISTED} entries.`);
  return lines.join('\n') + '\n';
}
