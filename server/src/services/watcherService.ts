import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as path from 'path';
import { EventEmitter } from 'events';
import { watch } from 'chokidar';
import { FileWatchEvent } from '../types';

type WatchEventType = 'change' | 'add' | 'unlink';
type EventHandler = (event: FileWatchEvent) => void;

/** Paths the watcher never reports. Matches both separators: chokidar passes backslash paths on Windows. */
export const IGNORED_PATH = /node_modules|\.git([\\/]|$)|\.tmp$/;

/**
 * A meeting folder's meeting.json: which version of its text is in use. Reported so that choosing a version in one
 * dashboard shows the new text in another one too. Matches both separators.
 */
export const MEETING_MANIFEST = /[\\/]meetings[\\/][^\\/]+[\\/]meeting\.json$/;
/** An AI tool run's record, written when it starts and when it ends: other dashboards learn a run is going. */
export const RUN_RECORD = /[\\/]\.situation-board[\\/]runs[\\/]CU-\d{4}-\d{4}\.json$/;
/** A task's owner record (#585): the task page shows whether an assistant was asked to work on it, in every dashboard. */
export const TASK_OWNER_RECORD = /[\\/]\.situation-board[\\/]task-owners[\\/]TASK-\d{4}-\d{4}\.json$/;

/** Distinct watch errors logged per start, so running out of file handles cannot flood the log. */
const MAX_LOGGED_ERRORS = 50;

/** Folder links followed by the recursive watcher, each with a watch of its own: bounds a workspace full of links. */
const MAX_LINKED_FOLDERS = 200;

/**
 * Which watcher to use. chokidar watches each folder on its own; on macOS closing those handles is synchronous and
 * rebuilds libuv's FSEvents stream each time, so a workspace of thousands of folders blocked the whole server for
 * minutes (at start of a switch, at shutdown, and whenever chokidar re-watched a folder). macOS and Windows watch a whole
 * tree natively, so there one recursive watch is used ('recursive'). Linux has no recursive watch of its own: chokidar.
 */
export type WatcherBackend = 'recursive' | 'chokidar';
const DEFAULT_BACKEND: WatcherBackend = process.platform === 'darwin' || process.platform === 'win32' ? 'recursive' : 'chokidar';

/** What start() runs: chokidar's FSWatcher, or the recursive watcher below. Both say 'ready' after the first look. */
interface Backend {
  close(): Promise<void>;
  once(event: 'ready', listener: () => void): unknown;
}

/** Files the dashboard reports: Markdown, routine and digest run state, a meeting's meeting.json and a run's record. */
function reported(filePath: string): boolean {
  const routineState = filePath.endsWith(path.join('.situation-board', 'routines', 'state.json'))
    || filePath.endsWith(path.join('.situation-board', 'routines', 'system-cleanup-state.json'))
    || filePath.endsWith(path.join('.situation-board', 'routines', 'meeting-digest-state.json'))
    // Its settings too: Analyze automatically switched off changes what waits on the user (the Context dot).
    || filePath.endsWith(path.join('.situation-board', 'routines', 'meeting-digest.json'));
  return filePath.endsWith('.md') || routineState || MEETING_MANIFEST.test(filePath) || RUN_RECORD.test(filePath) || TASK_OWNER_RECORD.test(filePath);
}

/**
 * One recursive watch of the workspace, plus one for each folder linked into it (a recursive watch does not follow
 * links), found by a first look through the workspace and again whenever something is added. Paths are reported as
 * the workspace names them, through the link. Links that loop back are not followed (`isLinkLoop`).
 */
class RecursiveWatcher extends EventEmitter implements Backend {
  /** Watched trees by the path the workspace names them by: the workspace itself first, then linked folders. */
  private readonly watches = new Map<string, fs.FSWatcher>();
  private closed = false;

  constructor(
    private readonly root: string,
    realRoot: string,
    private readonly skip: (filePath: string) => boolean,
    private readonly isLinkLoop: (dir: string) => boolean,
    private readonly onPath: (filePath: string) => void,
    private readonly onError: (err: NodeJS.ErrnoException) => void,
  ) {
    super();
    this.watch(root, realRoot);
    void this.scan(root, 0).catch(() => {}).finally(() => { if (!this.closed) this.emit('ready'); });
  }

  private watch(named: string, real: string): void {
    if (this.closed || this.watches.has(named) || this.watches.size > MAX_LINKED_FOLDERS) return;
    let watcher: fs.FSWatcher;
    try {
      watcher = fs.watch(real, { recursive: true, persistent: true }, (eventType, name) => {
        if (name) this.event(path.join(named, name.toString()), eventType === 'rename');
      });
    } catch (err) {
      this.onError(Object.assign(err as NodeJS.ErrnoException, { path: named }));
      return;
    }
    watcher.on('error', (err: NodeJS.ErrnoException) => this.onError(Object.assign(err, { path: err.path ?? named })));
    this.watches.set(named, watcher);
  }

  private event(filePath: string, created: boolean): void {
    if (this.closed || this.skip(filePath)) return;
    // Something added, moved or removed: a folder link may have come or gone with it.
    if (created) void this.relink(filePath).catch(() => {});
    this.onPath(filePath);
  }

  /** Stops watching links at or below `filePath` that no longer lead where they did; follows a new one. */
  private async relink(filePath: string): Promise<void> {
    for (const [named, watcher] of this.watches) {
      if (named === this.root || (named !== filePath && !named.startsWith(filePath + path.sep))) continue;
      const st = await fsp.stat(named).catch(() => null);
      if (!st?.isDirectory()) { watcher.close(); this.watches.delete(named); }
    }
    const st = await fsp.lstat(filePath).catch(() => null);
    if (st?.isSymbolicLink()) await this.follow(filePath, 0);
    else if (st?.isDirectory()) await this.scan(filePath, 0);
  }

  /** Watches a link to a folder, unless it loops back, and the links inside it. */
  private async follow(link: string, depth: number): Promise<void> {
    if (this.watches.has(link)) return;
    const st = await fsp.stat(link).catch(() => null);
    if (!st?.isDirectory() || this.isLinkLoop(link)) return;
    const real = realPath(link);
    if (!real) return;
    this.watch(link, real);
    await this.scan(link, depth + 1);
  }

  /** Looks through `dir` for links to folders. */
  private async scan(dir: string, depth: number): Promise<void> {
    if (this.closed || depth > 64) return;
    const entries = await fsp.readdir(dir, { withFileTypes: true }).catch(() => [] as fs.Dirent[]);
    for (const entry of entries) {
      const entryPath = path.join(dir, entry.name);
      if (this.skip(entryPath)) continue;
      if (entry.isSymbolicLink()) await this.follow(entryPath, depth);
      else if (entry.isDirectory()) await this.scan(entryPath, depth + 1);
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const watcher of this.watches.values()) watcher.close();
    this.watches.clear();
  }
}

export class WatcherService {
  private watcher: Backend | null = null;

  /** `backend` is for tests; by default one recursive watch on macOS and Windows, chokidar elsewhere. */
  constructor(private readonly backend: WatcherBackend = DEFAULT_BACKEND) {}
  private handlers: Map<WatchEventType, EventHandler[]> = new Map();
  private ownWrites = new Set<string>();
  private debounceTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** Watch errors already logged, so a folder that stays unreadable is reported once, not on every rescan. */
  private loggedErrors = new Set<string>();

  start(workspacePath: string): void {
    if (this.watcher) {
      this.stop();
    }

    // chokidar 4+ no longer expands globs, so watch the folder and filter here.
    const skipDirs = [
      path.join(workspacePath, '.situation-board', 'cache'),
      path.join(workspacePath, '.situation-board', 'logs'),
      // Soft deletes and backups: a cleanup run moving many files there must not flood the dashboard.
      path.join(workspacePath, '.situation-board', 'trash'),
      // Chat conversations are saved while an answer streams; the chat follows its own stream.
      path.join(workspacePath, '.situation-board', 'chat'),
    ];
    // Symlinked folders are followed (a folder kept on a shared drive), except a link back to a folder the path already
    // went through: chokidar would crawl that loop a level deeper each time, a copy of the workspace per level.
    const realRoot = realPath(workspacePath) ?? path.resolve(workspacePath);
    const isLinkLoop = (dir: string): boolean => {
      const real = realPath(dir);
      if (real === null) return true; // a loop the system already refuses to resolve, or a broken link
      // No link on the way from the workspace folder: the usual case, and never a loop.
      if (path.relative(realRoot, real) === path.relative(workspacePath, dir)) return false;
      // Only folders reached through a link get here, so the extra lookups stay off the usual path.
      for (let up = path.dirname(dir); up.length >= workspacePath.length; up = path.dirname(up)) {
        if (realPath(up) === real) return true;
        if (path.dirname(up) === up) break;
      }
      return false;
    };
    this.loggedErrors.clear();
    const skipped = (filePath: string): boolean => IGNORED_PATH.test(filePath)
      || skipDirs.some((dir) => filePath === dir || filePath.startsWith(dir + path.sep));

    const dispatch = (type: WatchEventType, filePath: string): void => {
      const event: FileWatchEvent = { type, path: filePath, timestamp: new Date().toISOString() };
      for (const handler of this.handlers.get(type) || []) handler(event);
    };

    // Debounced per file; `resolve` says what to report once the file has been quiet for a moment (null: nothing).
    const emitEvent = (filePath: string, resolve: () => Promise<WatchEventType | null> | WatchEventType | null): void => {
      // Skip if this was triggered by our own write
      if (this.ownWrites.has(filePath)) return;
      const existing = this.debounceTimers.get(filePath);
      if (existing) clearTimeout(existing);
      const timer = setTimeout(() => {
        this.debounceTimers.delete(filePath);
        void Promise.resolve(resolve()).then((type) => {
          // Stopped or restarted meanwhile: that watcher's events are not reported any more.
          if (type && this.watcher === current) dispatch(type, filePath);
        }, () => {});
      }, 300);
      this.debounceTimers.set(filePath, timer);
    };

    // Without a listener, chokidar's 'error' (an unreadable folder, a link loop) is thrown and stops the server.
    // Such a folder is not watched; everything else is.
    const onError = (err: unknown): void => {
      const { code, path: where } = err as NodeJS.ErrnoException;
      const key = `${code}:${where}`;
      if (this.loggedErrors.has(key) || this.loggedErrors.size > MAX_LOGGED_ERRORS) return;
      this.loggedErrors.add(key);
      if (this.loggedErrors.size > MAX_LOGGED_ERRORS) {
        console.warn('[watcher] More folders cannot be watched; further errors are not logged.');
        return;
      }
      console.warn(`[watcher] ${where ?? 'workspace'}: ${code ?? (err as Error).message}; changes there are not shown live.`);
    };

    let current: Backend;
    if (this.backend === 'recursive') {
      // The system reports a path, not what happened: once the file is quiet, it is a change, a new file (added or
      // moved there meanwhile) or gone. A folder is never reported, nor a file the dashboard does not show.
      // A file is new when this watcher has not reported it yet and it was made after the watcher started (macOS keeps
      // saying "created" for a while after a file is made, so the system's word for it is not enough).
      const startedAt = Date.now();
      const present = new Set<string>();
      const onPath = (filePath: string): void => {
        emitEvent(filePath, async () => {
          if (!reported(filePath)) return null;
          const st = await fsp.stat(filePath).catch(() => null);
          if (!st) {
            present.delete(filePath);
            return 'unlink';
          }
          if (!st.isFile()) return null;
          const known = present.has(filePath);
          present.add(filePath);
          return !known && st.birthtimeMs >= startedAt - 1000 ? 'add' : 'change';
        });
      };
      current = new RecursiveWatcher(workspacePath, realRoot, skipped, isLinkLoop, onPath, onError);
    } else {
      const chokidar = watch(workspacePath, {
        ignored: (filePath, stats) => {
          if (skipped(filePath)) return true;
          if (stats?.isDirectory() && isLinkLoop(filePath)) return true;
          // Only the files the dashboard reports (a failed run writes no task, and the dashboard must still show its run
          // state). Directories must pass so their contents are watched.
          return Boolean(stats?.isFile()) && !reported(filePath);
        },
        persistent: true,
        ignoreInitial: true,
        awaitWriteFinish: { stabilityThreshold: 200, pollInterval: 100 },
      });
      chokidar.on('change', (p) => emitEvent(p, () => 'change'));
      chokidar.on('add', (p) => emitEvent(p, () => 'add'));
      chokidar.on('unlink', (p) => emitEvent(p, () => 'unlink'));
      chokidar.on('error', onError);
      current = chokidar;
    }
    this.watcher = current;
  }

  stop(): void {
    for (const timer of this.debounceTimers.values()) {
      clearTimeout(timer);
    }
    this.debounceTimers.clear();

    if (this.watcher) {
      this.watcher.close().catch(() => {});
      this.watcher = null;
    }
  }

  on(event: WatchEventType, handler: EventHandler): void {
    const existing = this.handlers.get(event) || [];
    this.handlers.set(event, [...existing, handler]);
  }

  off(event: WatchEventType, handler: EventHandler): void {
    const existing = this.handlers.get(event) || [];
    this.handlers.set(event, existing.filter((h) => h !== handler));
  }

  /** Call before writing a file to suppress the resulting watch event */
  markOwnWrite(filePath: string): void {
    this.ownWrites.add(filePath);
    // Auto-clear after 2 seconds
    setTimeout(() => this.ownWrites.delete(filePath), 2000);
  }
}

/** The real path of an existing file or folder, or null when it cannot be resolved (missing, a loop, no access). */
function realPath(p: string): string | null {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return null;
  }
}

// Singleton instance
export const watcherService = new WatcherService();
