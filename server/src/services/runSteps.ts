import * as fs from 'node:fs';
import * as path from 'node:path';

/**
 * One step of a run, as the dashboard shows it while the run goes (#246): what kind of tool call it was and the
 * workspace file or folder it touched. Never file contents, search terms, commands, their output or the agent's
 * own text. Kept in memory for the run only, never saved.
 */
export interface RunStep {
  kind: 'read' | 'search' | 'list' | 'write' | 'edit' | 'command' | 'skill' | 'other';
  /**
   * Workspace-relative, with "/" separators, and only for a file or folder that exists in the workspace (through any
   * symlinks): the agent picks this text, so a name it made up, which could be copied content, is never shown.
   * null when the call named none, the workspace itself, or a path that could not be confirmed.
   */
  path: string | null;
  /** A new file being written: the existing workspace folder it goes in ("" for the workspace itself), not its name. */
  folder?: string;
  /** The call named a path outside the workspace: shown as such, never the path. */
  outside?: boolean;
  /** For a skill or another tool: its name, when it is a plain name. */
  name?: string;
}

const MAX_PATH = 300;
const NAME = /^[A-Za-z][\w:.-]{0,63}$/;

/** Claude Code's tools and what each one's step is: its kind and the input that names a file or folder. */
const TOOLS: Record<string, { kind: RunStep['kind']; input?: string }> = {
  Read: { kind: 'read', input: 'file_path' },
  Write: { kind: 'write', input: 'file_path' },
  Edit: { kind: 'edit', input: 'file_path' },
  MultiEdit: { kind: 'edit', input: 'file_path' },
  NotebookEdit: { kind: 'edit', input: 'notebook_path' },
  Grep: { kind: 'search', input: 'path' },
  Glob: { kind: 'list', input: 'path' },
  LS: { kind: 'list', input: 'path' },
  Bash: { kind: 'command' },
  Skill: { kind: 'skill' },
};
/** Bookkeeping, not work the user would recognise as a step. */
const SKIPPED = new Set(['TodoWrite', 'ToolSearch']);

/** Control, format (direction) and line-separator characters: a value holding any is not shown at all. */
const UNSAFE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
/** Home and UNC spellings, and off Windows drive letters and backslashes: never resolved here, so never shown. */
const FOREIGN = /^~|^[\\/]{2}[^\\/]/;
const FOREIGN_POSIX = /^[A-Za-z]:|\\/;

const inside = (rel: string) => rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
/** The name to show, or null when the real name holds unsafe characters (a link can lead to one). */
const shown = (rel: string): string | null => {
  if (UNSAFE.test(rel)) return null;
  const text = rel.split(path.sep).join('/');
  return text.length > MAX_PATH ? `…${text.slice(-MAX_PATH)}` : text;
};
const exists = (p: string) => { try { fs.lstatSync(p); return true; } catch { return false; } };
const real = (p: string): string | null => { try { return fs.realpathSync(p); } catch { return null; } };

/**
 * What a step may show of a path the agent named. `roots` are the workspace path and its real path. Shown only when it
 * exists in the workspace once symlinks are followed; a new file (`write`) shows the existing folder it goes in.
 */
function relative(raw: unknown, roots: string[], write: boolean): Pick<RunStep, 'path' | 'folder' | 'outside'> {
  if (typeof raw !== 'string' || !raw.trim() || UNSAFE.test(raw) || raw.length > 4096) return { path: null };
  if (FOREIGN.test(raw) || (path.sep === '/' && FOREIGN_POSIX.test(raw))) return { path: null, outside: true };
  const realRoot = real(roots[roots.length - 1]!) ?? roots[0]!;
  let named: string | null = null;
  for (const root of roots) {
    const rel = path.relative(root, path.resolve(root, raw));
    if (inside(rel)) { named = path.join(realRoot, rel); break; }
  }
  if (named === null) return { path: null, outside: true };
  const target = real(named);
  if (target !== null) {
    const rel = path.relative(realRoot, target);
    if (!inside(rel)) return { path: null, outside: true };
    return { path: rel === '' ? null : shown(rel) };
  }
  // Not there yet: the folder it goes in, if that exists in the workspace. A dangling link is not a new file.
  if (!write || exists(named)) return { path: null };
  const parent = real(path.dirname(named));
  if (parent === null) return { path: null };
  const rel = path.relative(realRoot, parent);
  if (!inside(rel)) return { path: null, outside: true };
  if (rel === '') return { path: null, folder: '' };
  const folder = shown(rel);
  return folder === null ? { path: null } : { path: null, folder };
}

/** The steps in one line of Claude Code's stream-json output: one per tool call in an assistant message. */
export function stepsFromMessage(message: Record<string, unknown>, roots: string[]): { id: string; step: RunStep }[] {
  if (message['type'] !== 'assistant') return [];
  const inner = message['message'];
  const content = typeof inner === 'object' && inner !== null ? (inner as Record<string, unknown>)['content'] : undefined;
  if (!Array.isArray(content)) return [];
  const steps: { id: string; step: RunStep }[] = [];
  for (const block of content as unknown[]) {
    if (typeof block !== 'object' || block === null) continue;
    const b = block as Record<string, unknown>;
    if (b['type'] !== 'tool_use' || typeof b['id'] !== 'string' || typeof b['name'] !== 'string') continue;
    if (SKIPPED.has(b['name'])) continue;
    const input = typeof b['input'] === 'object' && b['input'] !== null ? b['input'] as Record<string, unknown> : {};
    const tool = TOOLS[b['name']];
    let step: RunStep;
    if (!tool) step = { kind: 'other', path: null, ...(NAME.test(b['name']) ? { name: b['name'] } : {}) };
    else if (tool.kind === 'skill') step = { kind: 'skill', path: null, ...(typeof input['skill'] === 'string' && NAME.test(input['skill']) ? { name: input['skill'] } : {}) };
    else step = { kind: tool.kind, ...(tool.input ? relative(input[tool.input], roots, tool.kind === 'write' || tool.kind === 'edit') : { path: null }) };
    steps.push({ id: b['id'], step });
  }
  return steps;
}

/** Tools that write a file, and the input that names it. */
const WRITE_TOOLS: Record<string, string> = { Write: 'file_path', Edit: 'file_path', MultiEdit: 'file_path', NotebookEdit: 'notebook_path' };

/**
 * Calls and results are paired within one parent (a sub-agent's calls have their own ids): '' for the main agent, the
 * parent's id, or null when the field is there but not a usable id (that message is then ignored, never merged).
 */
function scope(message: Record<string, unknown>): string | null {
  const parent = message['parent_tool_use_id'];
  if (parent === undefined || parent === null) return '';
  return typeof parent === 'string' && parent.length > 0 && parent.length <= 200 && !UNSAFE.test(parent) ? parent : null;
}

const usableId = (id: unknown): id is string => typeof id === 'string' && id.length > 0 && id.length <= 200 && !UNSAFE.test(id);

/**
 * Every tool call in one assistant message: its id (with its scope) and, for a file write, the target as the agent named
 * it (null for any other tool, or a write whose target is not usable). Kept on the server only (#585 part 6b).
 */
export function writeCallsFromMessage(message: Record<string, unknown>): { key: string; target: string | null }[] {
  if (message['type'] !== 'assistant') return [];
  const sc = scope(message);
  if (sc === null) return [];
  const inner = message['message'];
  const content = typeof inner === 'object' && inner !== null ? (inner as Record<string, unknown>)['content'] : undefined;
  if (!Array.isArray(content)) return [];
  const out: { key: string; target: string | null }[] = [];
  for (const block of content as unknown[]) {
    if (typeof block !== 'object' || block === null) continue;
    const b = block as Record<string, unknown>;
    if (b['type'] !== 'tool_use' || !usableId(b['id'])) continue;
    const field = typeof b['name'] === 'string' ? WRITE_TOOLS[b['name']] : undefined;
    const input = typeof b['input'] === 'object' && b['input'] !== null ? b['input'] as Record<string, unknown> : {};
    const raw = field ? input[field] : undefined;
    const target = typeof raw === 'string' && raw.trim() && raw.length <= 4096 && !UNSAFE.test(raw) ? raw : null;
    out.push({ key: `${sc}\n${b['id']}`, target });
  }
  return out;
}

/**
 * The tool results in one user message: their call id (with its scope) and whether the tool reported success. `is_error`
 * left out means success (the protocol's default); any value other than `false` or absent counts as not a success.
 */
export function toolResultsFromMessage(message: Record<string, unknown>): { key: string; ok: boolean }[] {
  if (message['type'] !== 'user') return [];
  const sc = scope(message);
  if (sc === null) return [];
  const inner = message['message'];
  const content = typeof inner === 'object' && inner !== null ? (inner as Record<string, unknown>)['content'] : undefined;
  if (!Array.isArray(content)) return [];
  const out: { key: string; ok: boolean }[] = [];
  for (const block of content as unknown[]) {
    if (typeof block !== 'object' || block === null) continue;
    const b = block as Record<string, unknown>;
    if (b['type'] !== 'tool_result' || !usableId(b['tool_use_id'])) continue;
    const flag = b['is_error'];
    out.push({ key: `${sc}\n${b['tool_use_id']}`, ok: flag === undefined || flag === false });
  }
  return out;
}

/**
 * Pairs file-write calls with their results within one run (#585 part 6b). `feed` takes each stream-json message and
 * returns the targets of writes whose one result just said success. Every call id is remembered for the whole run:
 * an id seen twice (another tool, a reuse after its result) is never trusted, and a second result for an id confirms
 * nothing. A result with no call, an error or a malformed flag confirms nothing; nothing is inferred from silence. Once
 * more than `max` ids were seen, it confirms nothing more for this run (bounded memory, never a guess).
 */
export class WritePairing {
  /** Call id → the write target while it waits; null when it is not (or no longer) a trustworthy write. */
  private readonly calls = new Map<string, string | null>();
  private full = false;
  constructor(private readonly max = 2000) {}

  feed(message: Record<string, unknown>): string[] {
    if (this.full) return [];
    for (const { key, target } of writeCallsFromMessage(message)) {
      this.calls.set(key, this.calls.has(key) ? null : target);
      if (this.calls.size > this.max) { this.full = true; this.calls.clear(); return []; }
    }
    const confirmed: string[] = [];
    for (const { key, ok } of toolResultsFromMessage(message)) {
      // A result before (or without) its call: remembered as used up, so a later call with that id is never confirmed.
      if (!this.calls.has(key)) {
        this.calls.set(key, null);
        if (this.calls.size > this.max) { this.full = true; this.calls.clear(); return []; }
        continue;
      }
      const target = this.calls.get(key);
      // Used up: a replayed result, or the same id called again, confirms nothing.
      this.calls.set(key, null);
      if (ok && target) confirmed.push(target);
    }
    return confirmed;
  }
}
