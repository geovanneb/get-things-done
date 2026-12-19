import * as os from 'os';
import * as path from 'path';
import * as fs from 'fs';
import * as fsp from 'fs/promises';
import { spawn, ChildProcess } from 'child_process';
import { createHash } from 'crypto';
import { EventEmitter } from 'events';
import { WorkspaceService, selectedWorkspacePath, withWorkspacePath } from './workspace';
import { findCommand, installUrl } from './aiToolDetection';
import { ContextUpdateService, proposalTarget, updateId } from './contextUpdateService';
import { categoryIds } from './contextCategories';
import { GATE_TOOL, readGateLog, removeApprovalGate, writeApprovalGate, type ApprovalGate } from './approvalGate';
import { processAlive, setAnalysisRunning } from './runState';
import { refuseWhileUpdating } from './appActivity';
import { stepsFromMessage, WritePairing, type RunStep } from './runSteps';
import { acquireLease, launchUnderLease, releaseLease } from './runSlotLease';
import { parseMarkdown } from '../utils/markdown';
import { part, said, type SaidPart } from '../i18n/said';

/** A run's English message and its catalog parts (`message_parts`), from `said`'s parts. */
function worded(...parts: Parameters<typeof said>): { message: string; message_parts: SaidPart[] } {
  const w = said(...parts);
  return { message: w.message, message_parts: w.said };
}
import { workspaceEntry, writeWorkspaceFile } from '../utils/files';
import { CHOSEN_FOLDER_PROBLEM, accountKey, holdFolder, withChosenFolder } from './assistantAccountFolder';

/**
 * Runs the workspace's own agent commands without a window, with the AI tool the user already has.
 *
 * The commands and the workspace instructions stay the only source of truth: the runner sends exactly what
 * the user would type (`/gtd-context-analyze CU-…`). It writes no prompt of its own.
 *
 * The first runner is the installed Claude Code CLI, signed in with the user's Claude plan:
 *   claude -p "/gtd-context-analyze CU-…" --setting-sources project --permission-mode dontAsk
 *     --strict-mcp-config --settings '{"disableAllHooks":true}' …
 * What that does and does not promise:
 * - It runs under the workspace's own permission rules, as when the user runs the command in Claude Code;
 *   `dontAsk` turns every permission prompt into a refusal. It is not a sandbox: the rules decide what it may
 *   write. Personal settings stay out (`project` only); hooks and MCP servers are off for unattended runs.
 * - It uses the plan, not an API account: API-key and provider variables are removed from its environment, a
 *   workspace that sets them is refused, Claude Code must report a claude.ai sign-in, and a run that still
 *   reports an API key at startup is stopped at once.
 * - Claude Code ignores a workspace's allow rules until it trusts the folder it files the workspace under: the
 *   folder itself, or its repository's root, never a folder above that. The runner checks that before starting and
 *   stops a run that reports it anyway; it never changes trust itself.
 *
 * One run at a time, pinned to the workspace it started in, with its own process group so Stop ends everything
 * it started. A small record per update in `.situation-board/runs/` says how the last run ended.
 *
 * An analysis asked for while another run is going waits in line (#344), in memory only, and starts when that run
 * ends however it ends. An apply never waits: it is refused while another run is going, so the user starts it
 * knowingly, with the accepted changes as they are then.
 */

/** `queued`: waiting in line for the run going now; never saved, lost when the dashboard restarts. */
export type RunStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled';

/** The workspace commands the dashboard can run: analyze a ready update, apply an approved one. */
export type RunCommand = 'analyze' | 'apply';

/** How a run started from the dashboard ended: what the page needs to say so, never more. */
export interface RunFinished { workspace: string; update_id: string; command: RunCommand; status: Exclude<RunStatus, 'queued' | 'running'> }

/**
 * Says when a run started from the dashboard ends, after its record is saved ('finished', RunFinished), and that a run
 * was queued, started, ended or left the line ('change', with its workspace): views that show whether an update waits
 * on the user read again. A queued run is never saved, so the file watcher cannot tell them.
 */
export const runEvents = new EventEmitter();
const runsChanged = (workspace: string): void => { runEvents.emit('change', workspace); };

/** True when `workspace` is the one the dashboard shows now: only its pages hear that a run changed. */
export function shownWorkspace(workspace: string): boolean {
  try { return selectedWorkspacePath() === workspace; } catch { return false; }
}

export interface AgentRun {
  update_id: string;
  command: RunCommand;
  runner: string;
  status: RunStatus;
  started_at: string;
  ended_at: string | null;
  /** What happened, in plain words, and what to do next when it failed. */
  message: string;
  /**
   * The same message by catalog parts, for the interface language; absent on older records (see i18n/said.ts). Not
   * `said`, which is Claude Code's own words, quoted.
   */
  message_parts?: SaidPart[];
  /** Tool calls the workspace rules refused. A few are normal; the agent finds another way. */
  refused: number;
  turns: number | null;
  /** What the run would cost at API prices, as reported by the tool. On a plan it counts toward the plan's usage. */
  usage_usd: number | null;
  /** The process that ran it, so a restart can tell a finished run from one still going. */
  pid?: number | null;
  /**
   * While a run this dashboard started is going: its last steps and how many there were (#246). Kept in memory for
   * the run only, never in the saved record.
   */
  steps?: RunStep[];
  step_count?: number;
  /** While queued: its place in line, 1 for next. */
  position?: number;
  /** A queued run that was removed or dropped before it started: `message` says why. In memory only. */
  not_started?: boolean;
  /**
   * Why a run did not succeed, as data, so the page can say it in the interface language and tell an outcome that
   * still needs the user (accepted changes not recorded as applied) from one the update has moved past. Absent on
   * records saved before it existed.
   */
  reason?: RunReason;
  /** Claude Code's own words when it ended with an error, quoted as it said them (never translated). */
  said?: string;
}

/** Why a run ended without succeeding. `proposals`: for `outcomes_missing`, the accepted changes with no outcome. */
export type RunReasonCode = 'stopped' | 'stopped_half' | 'shutdown' | 'timeout' | 'api_key' | 'not_trusted'
  | 'outcomes_missing' | 'error_at_end' | 'sign_in' | 'max_turns' | 'plan_limit' | 'did_not_finish';
export interface RunReason { code: RunReasonCode; proposals?: string[] }

export type { RunStep };

export type ProblemCode = 'not_installed' | 'not_logged_in' | 'not_subscription' | 'auth_unknown' | 'not_trusted' | 'workspace_auth' | 'account_folder';

export interface RunnerStatus {
  id: string;
  label: string;
  installed: boolean;
  /** null when it could not be checked. */
  logged_in: boolean | null;
  /** Whether Claude Code trusts the workspace folder; null when that could not be verified. */
  trusted: boolean | null;
  problems: { code: ProblemCode; message: string }[];
  /**
   * Which Claude account runs use, as `claude auth status` reports it: a computer can have more than one sign-in
   * (another config folder). Runs use the one chosen in Settings (#505), else the one the dashboard's own environment
   * points to. Null when not signed in.
   */
  account?: RunnerAccount | null;
  /** The workspace the check was made for (GET /api/runner). */
  workspace?: string;
  /** Not installed: the tool maker's page that says how to install it (#522). */
  install_url?: string;
  /** The config folder the check used (`CLAUDE_CONFIG_DIR`); null for the default. */
  config_folder?: string | null;
  /** accountFingerprint of this check: what a hands-off confirmation keeps and compares. */
  account_fingerprint?: string;
  /**
   * Which account this check approved, as of now (folder and sign-in generation): a run is started only when the
   * account it is started with is still this one.
   */
  launch_key?: string;
}

export interface RunnerAccount { email: string | null; organization: string | null; plan: string | null }

/**
 * The account a check found, as a fingerprint: who (email, else organization) and in which config folder, hashed so it
 * can be kept in a workspace's settings without naming anyone. The confirmation for runs that start by themselves
 * (hands-off analysis) keeps it, and such a run starts only with that same account.
 */
export function accountFingerprint(status: Pick<RunnerStatus, 'account' | 'config_folder'>): string {
  const who = status.account?.email ?? status.account?.organization ?? '';
  return createHash('sha256').update(`${who}\u0000${status.config_folder ?? ''}`).digest('hex');
}

/** A short single-line string from the tool's output, or null. Never more than `max` characters. */
function shortText(value: unknown, max = 200): string | null {
  if (typeof value !== 'string') return null;
  const text = value.replace(/\s+/g, ' ').trim();
  return text ? (text.length > max ? `${text.slice(0, max - 1)}…` : text) : null;
}

export function accountOf(auth: Record<string, unknown>): RunnerAccount | null {
  const account = { email: shortText(auth['email']), organization: shortText(auth['orgName']), plan: shortText(auth['subscriptionType'], 40) };
  return account.email || account.organization || account.plan ? account : null;
}

/** Why the runner ended a run itself, when it did. */
export type StopReason = 'cancelled' | 'timeout' | 'not_trusted' | 'api_key' | 'shutdown';

/** What a finished process left behind, for the runner to explain. */
export interface RunOutcome {
  exit_code: number | null;
  /** The tool's final result, if it got that far. */
  result: { subtype?: string; is_error?: boolean; result?: string; num_turns?: number; total_cost_usd?: number; permission_denials?: unknown[] } | null;
  /** The end of what the tool wrote to stderr. */
  stderr: string;
  stopped?: StopReason;
  /**
   * Whether everything the run started was seen gone before `done` was called (#585): `uncertain` when the bounded wait
   * ended with part of the tree still there (or it cannot be told, on Windows after the main process exited).
   */
  cleanup?: 'verified' | 'uncertain';
}

export interface RunHandle {
  pid: number | null;
  /** Ends the run and everything it started; resolves once it is gone (or after a bounded wait). */
  stop(reason: StopReason): Promise<void>;
  /** Whether anything the run started may still be there (see treeAlive); false once it is gone. */
  alive?(): boolean;
}

/** Limits for one run; update runs use the defaults (MAX_TURNS, TIMEOUT_MS). */
export interface RunLimits { draft?: boolean; maxTurns: number; timeoutMs: number }

/** One AI tool that can run a workspace command unattended. */
export interface AgentRunnerAdapter {
  id: string;
  label: string;
  status(workspace: string): Promise<RunnerStatus>;
  /**
   * With `gate`, every permission prompt goes to the approval gate instead of being refused. `onStep` hears each tool
   * call as the run makes it (#246), as a step with no contents. `launchKey` is the `launch_key` of the check that
   * approved this run: the start is refused when the account changed since. `onWrite` hears a file write only once the
   * tool reported it done (#585 part 6b): the target as the agent named it, for the server to check; never shown.
   */
  start(workspace: string, prompt: string, done: (outcome: RunOutcome) => void, gate?: ApprovalGate, onStep?: (step: RunStep) => void, launchKey?: string, limits?: RunLimits, onWrite?: (target: string) => void): RunHandle;
}

const MAX_TURNS = 80;
const TIMEOUT_MS = 30 * 60 * 1000;
const PROBE_TIMEOUT_MS = 15_000;
// Stop, then a hard stop after this; the whole sequence stays well under the server's 10-second forced exit.
const KILL_GRACE_MS = 3_000;
const STDERR_KEEP = 4096;
const MAX_LINE = 1024 * 1024;
const MAX_HEARD = 500;
/** Tool call ids remembered per run for pairing writes with results; past this, no more saves are confirmed. */
const MAX_CALL_IDS = 2000;

/** Variables that would make Claude Code use an API account or another provider instead of the user's plan. */
export const BILLING_OVERRIDES = [
  'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_BEDROCK_BASE_URL',
  'ANTHROPIC_VERTEX_BASE_URL', 'ANTHROPIC_FOUNDRY_API_KEY', 'ANTHROPIC_FOUNDRY_BASE_URL', 'ANTHROPIC_FOUNDRY_RESOURCE',
  'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY',
];

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function httpError(status: number, message: string): Error {
  return Object.assign(new Error(message), { statusCode: status });
}

/** The environment for every Claude Code process the runner starts: the user's own, minus billing overrides. */
export function childEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env = { ...base };
  for (const name of BILLING_OVERRIDES) delete env[name];
  return env;
}

/**
 * The environment for every Claude Code process the dashboard starts (runner and chat): childEnv, with
 * `CLAUDE_CONFIG_DIR` set to the account chosen in Settings → Assistant accounts (#505). Nothing chosen: exactly the inherited environment. A chosen folder
 * that can no longer be used throws (409) rather than falling back to another account.
 */
export function runnerEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return withChosenFolder('claude-code', childEnv(base));
}

/** Claude Code's settings file for this environment: `$CLAUDE_CONFIG_DIR/.claude.json`, or `~/.claude.json`. */
export function claudeConfigFile(env: NodeJS.ProcessEnv): string {
  const dir = env['CLAUDE_CONFIG_DIR'];
  return dir ? path.join(dir, '.claude.json') : path.join(env['HOME'] ?? os.homedir(), '.claude.json');
}

/** A folder as Claude Code writes it in its project list: with forward slashes on Windows. */
export function claudeProjectKey(folder: string, platform: NodeJS.Platform = process.platform): string {
  return platform === 'win32' ? folder.replaceAll('\\', '/') : folder;
}

/**
 * On macOS the data volume is reached both as /x and as /System/Volumes/Data/x (a firmlink). realpath keeps whichever
 * spelling it is given, but Claude Code runs in the folder the system reports, the short one, and files trust there.
 * The short form is used only when it is the same folder.
 */
async function shortDataVolumePath(folder: string): Promise<string> {
  const prefix = '/System/Volumes/Data/';
  if (process.platform !== 'darwin' || !folder.startsWith(prefix)) return folder;
  const short = folder.slice(prefix.length - 1);
  const [long, same] = await Promise.all([fsp.stat(folder).catch(() => null), fsp.stat(short).catch(() => null)]);
  return long && same && long.dev === same.dev && long.ino === same.ino ? short : folder;
}

/** What a `.git` entry is, following a link: only a file or a folder marks a repository, as for Claude Code. */
async function gitEntry(file: string): Promise<'file' | 'folder' | null> {
  const stat = await fsp.stat(file).catch(() => null);
  return stat?.isFile() ? 'file' : stat?.isDirectory() ? 'folder' : null;
}

/** A worktree's bookkeeping file, read only when it is a regular file and not a link: Claude Code ignores others. */
async function bookkeeping(file: string): Promise<string | null> {
  const stat = await fsp.lstat(file).catch(() => null);
  return stat?.isFile() ? (await fsp.readFile(file, 'utf-8')).trim() : null;
}

/**
 * The main checkout of a linked worktree (`git worktree add`), whose root Claude Code files the worktree's trust
 * under. Any other `.git` file, or one that does not point back from the checkout's `worktrees/`, leaves the folder.
 */
async function mainCheckout(root: string): Promise<string> {
  try {
    const pointer = (await fsp.readFile(path.join(root, '.git'), 'utf-8')).trim();
    if (!pointer.startsWith('gitdir:')) return root;
    const admin = await shortDataVolumePath(path.resolve(root, pointer.slice('gitdir:'.length).trim()));
    const commondir = await bookkeeping(path.join(admin, 'commondir'));
    if (commondir === null) return root;
    const common = await shortDataVolumePath(path.resolve(admin, commondir));
    if (path.dirname(admin) !== path.join(common, 'worktrees')) return root;
    const gitdir = await bookkeeping(path.join(admin, 'gitdir'));
    if (gitdir === null) return root;
    // Git bookkeeping can use either spelling of the data volume, independently of the workspace path.
    const back = await shortDataVolumePath(await fsp.realpath(path.resolve(admin, gitdir)));
    const here = await shortDataVolumePath(await fsp.realpath(root));
    if (back !== path.join(here, '.git')) return root;
    if (path.basename(common) !== '.git') return (await gitEntry(path.join(common, '.git'))) ? root : common;
    return path.dirname(common);
  } catch {
    // A pointer that cannot be followed: the folder is the key.
    return root;
  }
}

/**
 * The folder Claude Code files a workspace's trust under: the root of the git repository the workspace is in (for a
 * linked worktree, its main checkout's), or the workspace folder itself outside a repository. Never a folder above.
 */
async function trustFolder(folder: string): Promise<string> {
  for (let dir = folder; ; dir = path.dirname(dir)) {
    const entry = await gitEntry(path.join(dir, '.git'));
    if (entry === 'folder') return dir;
    if (entry === 'file') return mainCheckout(dir);
    if (path.dirname(dir) === dir) return folder;
  }
}

/**
 * Whether Claude Code trusts this workspace enough to apply its permission rules: true, false, or null when its
 * settings cannot be read. Claude Code keeps trust in its own settings file; the runner only reads it. Outside a
 * repository (or up to its root), a trusted folder further up lets Claude Code start a session, but it applies the
 * workspace's allow rules only with the trust filed under the folder trustFolder finds; without them a run cannot
 * write anything.
 */
export async function workspaceTrusted(workspace: string, env: NodeJS.ProcessEnv = process.env): Promise<boolean | null> {
  let projects: Record<string, { hasTrustDialogAccepted?: unknown }>;
  try {
    projects = (JSON.parse(await fsp.readFile(claudeConfigFile(env), 'utf-8')) as { projects?: typeof projects }).projects ?? {};
  } catch {
    return null;
  }
  // Claude Code keys trust on the real folder it runs in, in NFC form: links, letter case and aliases such as /tmp
  // resolved, accented names composed (macOS keeps them decomposed on disk). The path as given never counts.
  const start = (await shortDataVolumePath(await fsp.realpath(workspace).catch(() => path.resolve(workspace)))).normalize('NFC');
  const key = claudeProjectKey((await trustFolder(start)).normalize('NFC'));
  return projects[key]?.hasTrustDialogAccepted === true;
}

/** What the workspace's own `.claude/settings.json` does about billing: the names it sets, if any. */
export async function workspaceBillingOverrides(workspace: string): Promise<string[]> {
  try {
    const settings = JSON.parse(await fsp.readFile(path.join(workspace, '.claude', 'settings.json'), 'utf-8')) as Record<string, unknown>;
    const env = (settings['env'] && typeof settings['env'] === 'object' ? settings['env'] : {}) as Record<string, unknown>;
    return [...BILLING_OVERRIDES.filter((n) => n in env), ...(settings['apiKeyHelper'] ? ['apiKeyHelper'] : [])];
  } catch {
    return [];
  }
}

/** Settings the runner adds on top of the workspace's for unattended runs: no hooks. A file, so no JSON goes through a shell. */
const draftPolicy = JSON.stringify({
  disableAllHooks: true,
  permissions: {
    blockReadsOutsideWorkingDirectories: true, blockWritesOutsideWorkingDirectories: true,
    deny: ['Edit', 'Write', 'Bash', 'Read(./.situation-board/**)', 'Read(./context-updates/**)', 'Read(./meetings/**)'],
  },
});

export const RUNNER_SETTINGS = JSON.stringify({ disableAllHooks: true }, null, 2) + '\n';

export function runnerSettingsFile(workspace: string): string {
  return path.join(workspace, '.situation-board', 'runs', 'runner-settings.json');
}

/**
 * Writes the settings both the runner and the chat pass to Claude Code. A `.situation-board` or `runs` folder that is
 * a link is refused before anything is made or written there (a workspace that never ran an analysis has no runs
 * folder yet: it is made here).
 */
export function writeRunnerSettings(workspace: string): Promise<string> {
  return writeWorkspaceFile(workspace, runnerSettingsFile(workspace), RUNNER_SETTINGS);
}

/** Windows starts .cmd and .bat programs only through cmd.exe. */
function viaCmd(bin: string): boolean {
  return process.platform === 'win32' && /\.(cmd|bat)$/i.test(bin);
}

/**
 * Starts a program without a shell where possible. On Windows a .cmd shim needs cmd.exe: the whole command line
 * is quoted by hand (program path included) and anything cmd.exe would still interpret is refused.
 */
export function launch(bin: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, stdin: 'ignore' | 'pipe' = 'ignore'): ChildProcess {
  if (!viaCmd(bin)) {
    return spawn(bin, args, { cwd, env, stdio: [stdin, 'pipe', 'pipe'], windowsHide: true, detached: process.platform !== 'win32' });
  }
  const parts = [bin, ...args].map((part) => {
    if (/["%!^\r\n]/.test(part)) throw httpError(400, 'Claude Code is installed in a folder the dashboard cannot start it from');
    return `"${part}"`;
  });
  return spawn(process.env['ComSpec'] ?? 'cmd.exe', ['/d', '/s', '/c', `"${parts.join(' ')}"`],
    { cwd, env, stdio: [stdin, 'pipe', 'pipe'], windowsHide: true, windowsVerbatimArguments: true });
}

/** Ends a process and everything it started: its process group on macOS and Linux, its tree on Windows. */
export function killTree(child: ChildProcess, hard: boolean): void {
  if (!child.pid) return;
  try {
    if (process.platform === 'win32') {
      spawn('taskkill', ['/pid', String(child.pid), '/T', ...(hard ? ['/F'] : [])], { windowsHide: true, stdio: 'ignore' });
    } else {
      process.kill(-child.pid, hard ? 'SIGKILL' : 'SIGTERM');
    }
  } catch {
    // Already gone.
  }
}

const gone = (child: ChildProcess) => child.exitCode !== null || child.signalCode !== null;

/**
 * Whether anything the process started is still there. On macOS and Linux its whole process group (children stay in
 * it after the main process exits); on Windows only the main process can be checked. Known limits: a descendant that
 * moves into a process group of its own (setsid, detached), and on Windows any child that outlives the main process,
 * cannot be found this way; following them would need a job object or tracking pids, which risks signalling a process
 * the run did not start.
 */
export function treeAlive(child: ChildProcess): boolean {
  if (!child.pid) return false;
  if (process.platform === 'win32') return !gone(child);
  try { process.kill(-child.pid, 0); return true; } catch (err) { return (err as NodeJS.ErrnoException).code === 'EPERM'; }
}

/** Resolves once nothing the process started is left, or after `ms` (then it may still be there). */
async function treeGone(child: ChildProcess, ms: number): Promise<boolean> {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 50))) {
    if (!treeAlive(child)) return true;
  }
  return !treeAlive(child);
}

/**
 * Stops a process tree: a polite request first, then a hard stop for whatever is still there after the grace time,
 * even when the main process already left (a child that ignored the request is stopped too). Resolves once the tree is
 * gone, or after twice the grace time.
 */
export async function stopTree(child: ChildProcess): Promise<void> {
  if (!treeAlive(child)) return;
  killTree(child, false);
  if (await treeGone(child, KILL_GRACE_MS)) return;
  killTree(child, true);
  await treeGone(child, KILL_GRACE_MS);
}

/**
 * `claude auth status --json` with `env` (its CLAUDE_CONFIG_DIR says which sign-in), with a hard deadline. No model is
 * called. Null when it could not be checked.
 */
export function probeAuthStatus(bin: string, env: NodeJS.ProcessEnv, timeoutMs = PROBE_TIMEOUT_MS): Promise<Record<string, unknown> | null> {
  return new Promise<Record<string, unknown> | null>((resolve) => {
    let out = '';
    let settled = false;
    // Set only once the probe has started: a launch that fails at once settles without it.
    const deadline: { timer?: ReturnType<typeof setTimeout> } = {};
    const settle = (value: Record<string, unknown> | null) => { if (!settled) { settled = true; if (deadline.timer) clearTimeout(deadline.timer); resolve(value); } };
    let child: ChildProcess;
    try { child = launch(bin, ['auth', 'status', '--json'], os.homedir(), env); } catch { settle(null); return; }
    deadline.timer = setTimeout(() => { killTree(child, true); settle(null); }, timeoutMs);
    child.stdout?.setEncoding('utf-8');
    child.stdout?.on('data', (chunk: string) => { out = (out + chunk).slice(-65536); });
    child.on('error', () => settle(null));
    child.on('exit', () => {
      let parsed: unknown = null;
      try { parsed = JSON.parse(out); } catch { /* not JSON */ }
      settle(isObject(parsed) ? parsed : null);
    });
  });
}

export class ClaudeCodeAdapter implements AgentRunnerAdapter {
  id = 'claude-code';
  label = 'Claude Code';
  private probe: { at: number; key: string; result: Promise<Record<string, unknown> | null> } | null = null;

  /**
   * `binary`, `env` and `probeTimeoutMs` are for tests; by default the installed `claude` and this process's environment
   * with the account folder chosen in Settings (runnerEnv).
   */
  constructor(
    private readonly binary: () => string | null = () => findCommand('claude'),
    private readonly env: () => NodeJS.ProcessEnv = () => runnerEnv(),
    private readonly probeTimeoutMs = PROBE_TIMEOUT_MS,
  ) {}

  /** `claude auth status --json` for the config folder `env` points to. Concurrent checks of one folder share a probe. */
  private authStatus(bin: string, env: NodeJS.ProcessEnv): Promise<Record<string, unknown> | null> {
    // A change of sign-in made from the dashboard is checked again at once, even for the same folder.
    const key = accountKey('claude-code', env);
    if (this.probe && this.probe.key === key && Date.now() - this.probe.at < 5_000) return this.probe.result;
    const result = probeAuthStatus(bin, env, this.probeTimeoutMs);
    this.probe = { at: Date.now(), key, result };
    return result;
  }

  async status(workspace: string): Promise<RunnerStatus> {
    const base = { id: this.id, label: this.label };
    const bin = this.binary();
    if (!bin) {
      return { ...base, installed: false, logged_in: null, trusted: null, problems: [{ code: 'not_installed', message: 'Claude Code is not installed on this computer. Install it, sign in once, then try again.' }], install_url: installUrl('claude-code') };
    }
    const problems: RunnerStatus['problems'] = [];
    // One environment for the whole check, so the sign-in and the trust come from the same config folder.
    let env: NodeJS.ProcessEnv;
    try { env = this.env(); } catch (err) {
      const message = (err as { statusCode?: number }).statusCode === 409 ? CHOSEN_FOLDER_PROBLEM : 'Could not check whether Claude Code is signed in. Open a terminal, run claude to make sure it starts and is signed in, then try again.';
      return { ...base, installed: true, logged_in: null, trusted: null, problems: [{ code: message === CHOSEN_FOLDER_PROBLEM ? 'account_folder' : 'auth_unknown', message }], account: null };
    }
    // Taken before the checks: a sign-in change while they run makes this check's approval stale.
    const launchKey = accountKey('claude-code', env);
    const auth = await this.authStatus(bin, env);
    const loggedIn = auth ? auth['loggedIn'] === true : null;
    if (auth === null) {
      problems.push({ code: 'auth_unknown', message: 'Could not check whether Claude Code is signed in. Open a terminal, run claude to make sure it starts and is signed in, then try again.' });
    } else if (!loggedIn) {
      problems.push({ code: 'not_logged_in', message: 'Claude Code is not signed in. Open a terminal, run claude, sign in, then try again.' });
    } else if (auth['authMethod'] !== 'claude.ai') {
      problems.push({ code: 'not_subscription', message: 'Claude Code is signed in with an API account, not a Claude plan. Running from the dashboard uses a Claude plan only; sign in with your Claude account, or run the command in Claude Code yourself.' });
    }
    const overrides = await workspaceBillingOverrides(workspace);
    if (overrides.length) {
      problems.push({ code: 'workspace_auth', message: `This workspace's .claude/settings.json sets ${overrides.join(', ')}, which would bill an API account instead of your plan. Remove it to run from the dashboard.` });
    }
    const trusted = await workspaceTrusted(workspace, env);
    if (trusted === false) {
      problems.push({ code: 'not_trusted', message: 'Claude Code has not trusted this workspace folder yet, so it would ignore the workspace\'s permission rules. Open a terminal in the workspace folder, run claude once and accept "trust this folder", then try again.' });
    }
    const account = auth && loggedIn ? accountOf(auth) : null;
    const folder = env['CLAUDE_CONFIG_DIR'] ?? null;
    return { ...base, installed: true, logged_in: loggedIn, trusted, problems, account, config_folder: folder, account_fingerprint: accountFingerprint({ account, config_folder: folder }), launch_key: launchKey };
  }

  start(workspace: string, prompt: string, done: (outcome: RunOutcome) => void, gate?: ApprovalGate, onStep?: (step: RunStep) => void, launchKey?: string, limits?: RunLimits, onWrite?: (target: string) => void): RunHandle {
    const bin = this.binary();
    if (!bin) throw httpError(409, 'Claude Code is not installed on this computer.');
    // Without a gate every prompt is refused (dontAsk). With one, prompts go to it: the only MCP server loaded.
    const permissions = gate
      ? ['--permission-mode', 'default', '--mcp-config', gate.mcpConfig, '--permission-prompt-tool', GATE_TOOL]
      : ['--permission-mode', 'dontAsk'];
    const args = ['-p', prompt, '--setting-sources', 'project', ...permissions,
      '--strict-mcp-config', '--settings', limits?.draft ? draftPolicy : runnerSettingsFile(workspace),
      ...(limits?.draft ? ['--disable-slash-commands', '--tools', 'Read,Glob,Grep'] : []),
      '--output-format', 'stream-json', '--verbose', '--no-session-persistence', '--max-turns', String(limits?.maxTurns ?? MAX_TURNS)];
    const env = this.env();
    // The account changed (another one chosen, or a sign-in or sign-out) since the check that approved this run.
    if (launchKey !== undefined && launchKey !== accountKey('claude-code', env)) {
      throw httpError(409, 'The Claude account for dashboard runs changed while this run was being checked. Start it again.');
    }
    const child = launch(bin, args, workspace, env);
    // Nobody signs this account out from the dashboard while the run uses it.
    const release = holdFolder('claude-code', env);
    let result: RunOutcome['result'] = null;
    let stderr = '';
    let pending = '';
    let draftToolsChecked = false;
    let invalidDraft = false;
    let stopped: StopReason | undefined;
    let finished = false;
    // Tool paths may come as the workspace path or its real path (a symlinked folder, /var on macOS).
    const roots = [workspace];
    try { roots.push(fs.realpathSync(workspace)); } catch { /* the workspace path alone */ }
    // Tool calls already heard, by id: the last MAX_HEARD only, so a long run stays small.
    const heard = new Set<string>();
    // File writes waiting for their result (#585 part 6b).
    const writes = new WritePairing(MAX_CALL_IDS);

    const stop = (reason: StopReason): Promise<void> => {
      stopped ??= reason;
      return stopTree(child);
    };
    const onLine = (line: string) => {
      let parsed: unknown;
      try { parsed = JSON.parse(line); } catch { return; }
      // Anything that is not a message object (null, a number, a list) is ignored, never read as one.
      if (!isObject(parsed)) return;
      const m = parsed;
      if (limits?.draft && m['type'] === 'system' && m['subtype'] === 'init') {
        draftToolsChecked = Array.isArray(m.tools) && m.tools.includes('Read')
          && m.tools.every(name => ['Read', 'Glob', 'Grep'].includes(name));
        if (!draftToolsChecked) { invalidDraft = true; void stop('cancelled'); }
      }
      if (m['type'] === 'result') {
        if (limits?.draft && (!draftToolsChecked || result)) invalidDraft = true;
        result = m as RunOutcome['result'];
      }
      // Started with an API key after all (from somewhere the runner cannot see): stop before any work is billed.
      if (m['type'] === 'system' && m['subtype'] === 'init' && m['apiKeySource'] && m['apiKeySource'] !== 'none') void stop('api_key');
      if (onStep && !finished) {
        for (const { id, step } of stepsFromMessage(m, roots)) {
          if (id.length > 200 || heard.has(id)) continue;
          heard.add(id);
          if (heard.size > MAX_HEARD) heard.delete(heard.values().next().value!);
          onStep(step);
        }
      }
      if (onWrite && !finished) for (const target of writes.feed(m)) onWrite(target);
    };
    child.stdout?.setEncoding('utf-8');
    child.stdout?.on('data', (chunk: string) => {
      pending += chunk;
      const lines = pending.split('\n');
      pending = lines.pop() ?? '';
      if (pending.length > MAX_LINE) { pending = ''; if (limits?.draft) invalidDraft = true; }
      lines.forEach(onLine);
    });
    child.stderr?.setEncoding('utf-8');
    child.stderr?.on('data', (chunk: string) => {
      stderr = (stderr + chunk).slice(-STDERR_KEEP);
      // Claude Code says this before any work: without trust its allow rules are ignored and nothing can be saved.
      // Checked on what was collected, so a message split across chunks is still seen.
      if (/has not been\s+trusted/i.test(stderr)) void stop('not_trusted');
    });
    const timer = setTimeout(() => void stop('timeout'), limits?.timeoutMs ?? TIMEOUT_MS);
    const finish = (exit: number | null) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      if (pending) onLine(pending);
      // Whatever the run started goes with it, even when the main process ended on its own; the run is reported ended
      // (and the next one may start) only once that is gone, or after the grace time.
      killTree(child, true);
      void treeGone(child, KILL_GRACE_MS).then((gone) => {
        release();
        done({ exit_code: exit, result: invalidDraft ? null : result, stderr, stopped, cleanup: gone ? 'verified' : 'uncertain' });
      });
    };
    child.on('error', () => finish(null));
    // A descendant can keep the output pipes open after the main process exits: do not wait for them forever.
    child.on('exit', (code) => setTimeout(() => finish(code), 2000).unref());
    child.on('close', (code) => finish(code));
    return { pid: child.pid ?? null, stop, alive: () => treeAlive(child) };
  }
}

const workspaceService = new WorkspaceService();

/** An accepted change that writes a file, as the run started with it. */
export interface AcceptedChange { id: string; action: string; target: string }

/** What an apply left behind: accepted changes the agent did not record as applied or merged, and the gate's log. */
export interface ApplyFacts { not_applied: string[]; refused_writes: string[] }

/** Turns what the tool left behind, and where the update ended up, into a status and a plain message. */
export function explainOutcome(outcome: RunOutcome, updateStatus: string | null, command: RunCommand = 'analyze', apply?: ApplyFacts): Pick<AgentRun, 'status' | 'message' | 'message_parts' | 'refused' | 'turns' | 'usage_usd' | 'reason' | 'said'> {
  const r = outcome.result;
  const a = command === 'analyze';
  const facts = {
    refused: Array.isArray(r?.permission_denials) ? r!.permission_denials!.length : 0,
    turns: typeof r?.num_turns === 'number' ? r.num_turns : null,
    usage_usd: typeof r?.total_cost_usd === 'number' ? r.total_cost_usd : null,
  };
  // Each message is made of catalog parts (see i18n/said.ts): the dashboard says them in the interface language.
  // Reset per outcome below; Claude Code's own words, quoted, are added once known.
  let quoted: string | null = null;
  const failed = (code: RunReasonCode, proposals: string[] | undefined, ...parts: Parameters<typeof said>) => ({
    ...facts, status: 'failed' as const, ...worded(...parts), reason: { code, ...(proposals?.length ? { proposals } : {}) }, ...(quoted ? { said: quoted } : {}),
  });
  switch (outcome.stopped) {
    case 'cancelled': {
      const half = a && updateStatus === 'analyzing' ? part('server.run.halfAnalyzed')
        : !a && updateStatus === 'applying' ? part('server.run.halfApplied') : null;
      return { ...facts, status: 'cancelled', ...worded(part('server.run.stopped'), half), reason: { code: half ? 'stopped_half' : 'stopped' } };
    }
    case 'shutdown': return failed('shutdown', undefined, part(a ? 'server.run.shutdownAnalyze' : 'server.run.shutdownApply'));
    case 'timeout': return failed('timeout', undefined, part(a ? 'server.run.timeoutAnalyze' : 'server.run.timeoutApply'));
    case 'api_key': return failed('api_key', undefined, part('server.run.apiKey'));
    case 'not_trusted': return failed('not_trusted', undefined, part(a ? 'server.run.notTrustedAnalyze' : 'server.run.notTrustedApply'));
    default: break;
  }
  const clean = outcome.exit_code === 0 && r?.subtype === 'success' && r.is_error !== true;
  // Claude Code ended the run with an error of its own (a usage limit, an outage): its short text, said as it is.
  const quote = r?.is_error === true ? shortText(r.result, 300) : null;
  const saidPart = quote ? part('server.run.claudeSaid', { said: quote }) : null;
  quoted = quote;
  if (a) {
    if (updateStatus === 'in_review' && clean) return { ...facts, status: 'succeeded', ...worded(part('server.run.analysisFinished')) };
    if (updateStatus === 'in_review') return failed('error_at_end', undefined, part('server.run.proposalsButError'), saidPart, part('server.run.checkThem'));
  } else {
    const missing = apply?.not_applied ?? [];
    const blocked = apply?.refused_writes.length ? part('server.run.refusedWrites', { files: apply.refused_writes.join(', ') }) : null;
    if (updateStatus === 'done' && clean && missing.length === 0) return { ...facts, status: 'succeeded', ...worded(part('server.run.changesWritten'), blocked) };
    if (updateStatus === 'done') {
      return failed(missing.length ? 'outcomes_missing' : 'error_at_end', missing.map((m) => m.split(' ')[0]!),
        missing.length ? part('server.run.finishedNotRecorded', { changes: missing.join(', ') }) : part('server.run.finishedButError'), saidPart, part('server.run.checkEach'), blocked);
    }
  }
  const text = `${r?.result ?? ''}\n${outcome.stderr}`;
  if (/failed to authenticate|oauth session expired|not logged in|please run \/login/i.test(text)) {
    return failed('sign_in', undefined, part(a ? 'server.run.signInAnalyze' : 'server.run.signInApply'));
  }
  if (r?.subtype === 'error_max_turns') return failed('max_turns', undefined, part(a ? 'server.run.maxTurnsAnalyze' : 'server.run.maxTurnsApply', { turns: MAX_TURNS }));
  const where = updateStatus ? part('server.run.updateNow', { status: updateStatus }) : null;
  // Classified on the whole text: a qualifier past the quoted 300 characters still counts.
  if (quote && typeof r?.result === 'string' && isPlanLimit(r.result)) {
    return failed('plan_limit', undefined, part('server.run.claudeStopped', { said: quote }), part('server.run.limitReached'), where, part(a ? 'server.run.limitAgainAnalyze' : 'server.run.limitAgainApply'));
  }
  return failed('did_not_finish', undefined, part(a ? 'server.run.didNotFinishAnalyze' : 'server.run.didNotFinishApply'), saidPart, where, part(a ? 'server.run.againAnalyze' : 'server.run.againApply'));
}

/**
 * Whether Claude Code's error says the signed-in account reached its plan's usage limit ("You've hit your weekly
 * limit"), as opposed to a server slowing requests down ("not your usage limit"), a full context or a size limit.
 */
export function isPlanLimit(text: string): boolean {
  // Other limits, and a limit said not to be the cause, never count: waiting for a plan reset would not help.
  if (/\bnot (?:your |the )?(?:usage |plan )?limit\b|\blimit (?:is |was |has )?not\b|\b(?:context|size|token|prompt|request|rate|output) limit\b/i.test(text)) return false;
  const plan = '(?:5-hour|five-hour|session|daily|weekly|monthly|usage|plan|opus|sonnet)';
  return new RegExp(`\\b(?:you've|you have) (?:hit|reached) your (?:${plan} )?limit\\b|\\b(?:usage|${plan}) limit (?:reached|exceeded|hit)\\b|\\b(?:5-hour|five-hour|session|daily|weekly|monthly|opus|sonnet) (?:usage )?limit\\b`, 'i').test(text);
}

interface Active {
  workspace: string;
  run: AgentRun;
  handle: RunHandle | null;
  stopRequested: StopReason | null;
  /** Set once the run has ended: from then on no "running" record may be written. */
  terminal: boolean;
  /** For an apply: the approval gate (removed after the run) and the accepted changes the run started with. */
  gate: ApprovalGate | null;
  accepted: AcceptedChange[];
  /** The run's last steps (at most KEEP_STEPS) and how many there were; in memory only. */
  steps: RunStep[];
  stepCount: number;
  /** Record writes for this run, one after the other, so an older one never lands after a newer one. */
  writes: Promise<void>;
  done: Promise<void>;
  resolveDone: () => void;
}

let active: Active | null = null;

/** An analysis waiting for the run going now. `service` is the runner it was asked of (its adapter starts it). */
interface Queued { workspace: string; run: AgentRun; service: AgentRunnerService }
/** First in, first out. In memory only: a restart of the dashboard forgets it. */
const queue: Queued[] = [];
/** While the dashboard stops: nothing in line starts. */
let closing = false;

/**
 * A task run (#585, taskRunner.ts) holding the same one-run slot: while it is set no update run starts, and an analysis
 * asked for waits in line as behind any run. Taken and freed synchronously, so the two kinds never both start.
 */
let taskSlot: { workspace: string; task_id: string } | null = null;
/** Stops the task run at shutdown (set by the task runner). */
let stopTaskRun: (() => Promise<void>) | null = null;

/** Whether a run of either kind holds the slot. */
function slotTaken(): boolean {
  return active !== null || taskSlot !== null;
}

/** Takes the one-run slot for a task run; false when any run holds it, or the dashboard is stopping. */
export function takeTaskSlot(workspace: string, taskId: string): boolean {
  if (slotTaken() || closing) return false;
  taskSlot = { workspace, task_id: taskId };
  return true;
}

/** Frees the slot a task run held, and starts the next analysis in line. */
export function freeTaskSlot(): void {
  taskSlot = null;
  startNext();
}

/** Registers how the task runner stops its run at shutdown. */
export function onStopTaskRun(fn: () => Promise<void>): void {
  stopTaskRun = fn;
}

/** A task run recorded as going (or ending) elsewhere, in another dashboard or before a restart: its task id. */
let taskRunElsewhere: ((workspace: string) => Promise<string | null>) | null = null;
export function onTaskRunElsewhere(fn: (workspace: string) => Promise<string | null>): void {
  taskRunElsewhere = fn;
}

/** What holds the slot, for a refusal: an update id or a task id. */
function slotHolder(): string {
  return active ? active.run.update_id : taskSlot ? taskSlot.task_id : '';
}

/** Starts the first queued run when nothing is going. Synchronous up to the slot being taken, so it never starts two. */
function startNext(): void {
  if (slotTaken() || closing) return;
  const next = queue.shift();
  if (next) void next.service.startQueued(next);
}

/** The steps shown while a run goes: the last ones, so a long run stays small. */
const KEEP_STEPS = 50;
/** How each update's last run ended, also when its record could not be saved. Keyed by workspace and update. */
const recent = new Map<string, AgentRun>();
const recentKey = (workspace: string, id: string) => `${workspace}\0${id}`;

export class AgentRunnerService {
  constructor(private readonly adapter: AgentRunnerAdapter = new ClaudeCodeAdapter()) {}

  async status(): Promise<RunnerStatus> {
    const workspace = workspaceService.getWorkspacePath();
    // Which workspace this check is for: a fix the page offers for it is bound to it (#522).
    return { ...(await this.adapter.status(workspace)), workspace };
  }

  private runDir(workspace: string): string {
    return path.join(workspace, '.situation-board', 'runs');
  }

  private runFile(workspace: string, id: string): string {
    return path.join(this.runDir(workspace), `${updateId(id)}.json`);
  }

  private async save(workspace: string, run: AgentRun): Promise<void> {
    await writeWorkspaceFile(workspace, this.runFile(workspace, run.update_id), JSON.stringify(run, null, 2) + '\n');
  }

  /** Queues a write of the run's record; a "running" record is skipped once the run has ended. */
  private record(current: Active): Promise<void> {
    current.writes = current.writes.then(async () => {
      if (current.run.status === 'running' && current.terminal) return;
      await this.save(current.workspace, current.run);
    });
    return current.writes;
  }

  private async readRecord(workspace: string, id: string): Promise<AgentRun | null> {
    // A linked runs folder is never read through: no record there (saving one is refused the same way).
    try { return JSON.parse(await fsp.readFile(await workspaceEntry(workspace, this.runFile(workspace, id)), 'utf-8')) as AgentRun; } catch { return null; }
  }

  /** The update's status; null when it does not exist. An update.md that cannot be read is an error, not "not found". */
  private async updateStatus(workspace: string, id: string): Promise<string | null> {
    let raw: string;
    try {
      raw = await fsp.readFile(path.join(workspace, 'context-updates', updateId(id), 'update.md'), 'utf-8');
    } catch {
      return null;
    }
    let status: unknown;
    try { status = (parseMarkdown(raw).data as Record<string, unknown>)['status']; } catch { status = undefined; }
    if (typeof status !== 'string') throw httpError(409, `The file of ${updateId(id)} (update.md) cannot be read; fix or recreate it first`);
    return status;
  }

  /** A run recorded as going whose process still exists: from before a restart of the dashboard. */
  async orphan(workspace: string): Promise<AgentRun | null> {
    const dir = await workspaceEntry(workspace, this.runDir(workspace), true).catch(() => null);
    const names = dir ? await fsp.readdir(dir).catch(() => [] as string[]) : [];
    for (const name of names) {
      if (!/^CU-\d{4}-\d{4}\.json$/.test(name)) continue; // not runner-settings.json, gate files
      const run = await this.readRecord(workspace, name.slice(0, -5));
      if (run?.status === 'running' && processAlive(run.pid)) return run;
    }
    return null;
  }

  /** For tests: true while a run holds the one-run slot. It is freed last, after the run's outcome is set and saved. */
  static busy(): boolean {
    return slotTaken();
  }

  /** For tests: the updates waiting in line, in order. */
  static queued(): string[] {
    return queue.map((q) => q.run.update_id);
  }

  private queuedView(workspace: string, uid: string): AgentRun | null {
    const index = queue.findIndex((q) => q.workspace === workspace && q.run.update_id === uid);
    return index < 0 ? null : { ...queue[index]!.run, position: index + 1 };
  }

  /** The current or last run for an update in this workspace, or null when there was none. */
  async get(id: string): Promise<AgentRun | null> {
    const uid = updateId(id);
    const workspace = workspaceService.getWorkspacePath();
    if (active && active.workspace === workspace && active.run.update_id === uid) {
      return active.run.status === 'running' ? { ...active.run, steps: [...active.steps], step_count: active.stepCount } : active.run;
    }
    const waiting = this.queuedView(workspace, uid);
    if (waiting) return waiting;
    // The saved record, unless it could not be saved or is older than what this dashboard last saw.
    const saved = await this.readRecord(workspace, uid);
    const remembered = recent.get(recentKey(workspace, uid)) ?? null;
    // For the same run, the ended state this dashboard saw wins over a "running" record that was left on disk.
    const sameRun = saved && remembered && saved.started_at === remembered.started_at;
    const run = !saved ? remembered : !remembered ? saved
      : sameRun ? (remembered.status !== 'running' ? remembered : saved)
      : saved.started_at > remembered.started_at ? saved : remembered;
    if (run?.status !== 'running') return run;
    if (processAlive(run.pid)) {
      return { ...run, ...worded(part('server.run.mayStillRun', { pid: String(run.pid) })) };
    }
    return { ...run, status: 'failed', ...worded(part('server.run.dashboardStopped')), reason: { code: 'shutdown' } };
  }

  /** The accepted creates and updates of an approved update: what an apply may write. Removals are the dashboard's. */
  private async acceptedTargets(workspace: string, id: string): Promise<AcceptedChange[]> {
    const raw = await fsp.readFile(path.join(workspace, 'context-updates', updateId(id), 'update.md'), 'utf-8');
    const data = parseMarkdown(raw).data as Record<string, unknown>;
    const proposals = data['proposals'];
    // A Kaizen may also change the instruction files and output templates; the user accepted each one by path.
    const kind = typeof data['kind'] === 'string' ? data['kind'] : null;
    if (!Array.isArray(proposals)) return [];
    const categories = await categoryIds(workspace);
    return proposals.flatMap((entry) => {
      const p = (entry && typeof entry === 'object' ? entry : {}) as Record<string, unknown>;
      const target = proposalTarget(p['target'], kind, categories);
      const writes = p['action'] === 'create' || p['action'] === 'update';
      return p['decision'] === 'accepted' && writes && target ? [{ id: String(p['id']), action: String(p['action']), target }] : [];
    });
  }

  /**
   * After an apply: the accepted changes the run started with that are not recorded, unchanged and accepted, with an
   * applied or merged outcome. A change dropped or altered by the agent, or an update.md that cannot be read, counts
   * as not done. This checks the record the agent kept, not the files themselves.
   */
  private async notApplied(workspace: string, id: string, started: AcceptedChange[]): Promise<string[]> {
    let proposals: unknown;
    let kind: string | null = null;
    try {
      const raw = await fsp.readFile(path.join(workspace, 'context-updates', updateId(id), 'update.md'), 'utf-8');
      const data = parseMarkdown(raw).data as Record<string, unknown>;
      proposals = data['proposals'];
      kind = typeof data['kind'] === 'string' ? data['kind'] : null;
    } catch {
      return started.map((c) => `${c.id} (the update could not be read to check)`);
    }
    const categories = await categoryIds(workspace);
    const now = new Map<string, Record<string, unknown>>();
    for (const entry of Array.isArray(proposals) ? proposals : []) {
      if (entry && typeof entry === 'object') now.set(String((entry as Record<string, unknown>)['id']), entry as Record<string, unknown>);
    }
    return started.flatMap((c) => {
      const p = now.get(c.id);
      const same = p && p['decision'] === 'accepted' && p['action'] === c.action && proposalTarget(p['target'], kind, categories) === c.target;
      const done = same && (p['outcome'] === 'applied' || p['outcome'] === 'merged');
      return done ? [] : [p && !same ? `${c.id} (changed during the run)` : c.id];
    });
  }

  /**
   * Starts `/gtd-context-analyze <id>` for an update that is ready. One run at a time: while another goes it waits in
   * line, unless `queue` is false (the meeting digest tries again on its next check instead).
   */
  startAnalysis(id: string, options: { queue?: boolean; expect_account?: string } = {}): Promise<AgentRun> {
    return this.start(id, 'analyze', options);
  }

  /**
   * Starts `/gtd-context-analyze <id>` for a ready update, or `/gtd-context-apply <id>` for an approved one. An apply
   * runs with the approval gate: it may write only the accepted files and the update's own folder. One run at a time:
   * an analysis asked for while another run goes is queued (status "queued"); an apply is refused.
   */
  async start(id: string, command: RunCommand, options: { queue?: boolean; expect_account?: string } = {}): Promise<AgentRun> {
    if (command !== 'analyze' && command !== 'apply') throw httpError(400, 'Invalid command: use analyze or apply');
    refuseWhileUpdating();
    const uid = updateId(id);
    const workspace = workspaceService.getWorkspacePath();
    const waiting = this.queuedView(workspace, uid);
    if (waiting && command === 'analyze') return waiting;
    if (slotTaken()) {
      const same = active !== null && active.workspace === workspace && active.run.update_id === uid;
      if (same || command === 'apply' || options.queue === false) throw httpError(409, `Another run is going (${slotHolder()}). Wait for it, or stop it first.`);
      return this.enqueue(workspace, uid);
    }
    return this.begin(workspace, uid, command, false, options.expect_account);
  }

  /**
   * Puts an analysis in line behind the run going now. The update is checked now, so a request that could not start
   * is refused at once; it is checked again when its turn comes.
   */
  private async enqueue(workspace: string, uid: string): Promise<AgentRun> {
    const status = await this.updateStatus(workspace, uid);
    if (status === null) throw httpError(404, `Context update not found: ${uid}`);
    if (status !== 'ready') throw httpError(409, `Cannot analyze while the update is "${status}"`);
    // Things moved during the check: the run may have ended, or the same request came twice.
    const waiting = this.queuedView(workspace, uid);
    if (waiting) return waiting;
    if (!slotTaken()) return this.begin(workspace, uid, 'analyze');
    if (active && active.workspace === workspace && active.run.update_id === uid) throw httpError(409, `Another run is going (${uid}). Wait for it, or stop it first.`);
    queue.push({
      workspace, service: this,
      run: {
        update_id: uid, command: 'analyze', runner: this.adapter.id, status: 'queued', started_at: new Date().toISOString(), ended_at: null,
        ...worded(part('server.run.queued')), refused: 0, turns: null, usage_usd: null, pid: null,
      },
    });
    runsChanged(workspace);
    return this.queuedView(workspace, uid)!;
  }

  /**
   * Starts a queued analysis whose turn came. One that can no longer start (the update changed, was deleted, the
   * dashboard shows another workspace, the runner has a problem) is dropped with the reason, and the next one goes.
   */
  async startQueued(entry: Queued): Promise<void> {
    try {
      // The turn comes from the end of the run before, which still carries the workspace pinned by the request that
      // started that run: the workspace open now is read outside it, and the start is pinned to the queued one's own.
      let selected: string | null = null;
      try { selected = selectedWorkspacePath(); } catch { /* none configured */ }
      if (selected !== entry.workspace) throw new Error('The dashboard now shows another workspace.');
      await withWorkspacePath(entry.workspace, () => this.begin(entry.workspace, entry.run.update_id, 'analyze', true));
    } catch (err) {
      const reason = (err as Error).message.trim();
      const dropped: AgentRun = {
        ...entry.run, status: 'cancelled', not_started: true, ended_at: new Date().toISOString(),
        ...worded(part('server.run.waitedNotStarted', { reason: `${reason}${/[.!?]$/.test(reason) ? '' : '.'}` })),
      };
      // Only when nothing newer was asked for this update meanwhile.
      if (!(active?.workspace === entry.workspace && active.run.update_id === entry.run.update_id)) recent.set(recentKey(entry.workspace, entry.run.update_id), dropped);
      runsChanged(entry.workspace);
      startNext();
    }
  }

  /** Takes the one-run slot and starts the run, after checking the update and the runner. */
  private async begin(workspace: string, uid: string, command: RunCommand, queued = false, expect?: string): Promise<AgentRun> {
    // An apply that stopped half way (status "applying") can continue: the apply command resumes and skips what is done.
    const allowedStatus = command === 'analyze' ? ['ready'] : ['approved', 'applying'];
    if (slotTaken() || closing) throw httpError(409, `Another run is going (${slotHolder()}). Wait for it, or stop it first.`);
    // Reserved before the first await, so two starts can never both pass the checks.
    let resolveDone!: () => void;
    const done = new Promise<void>((r) => { resolveDone = r; });
    const run: AgentRun = {
      update_id: uid, command, runner: this.adapter.id, status: 'running', started_at: new Date().toISOString(), ended_at: null,
      ...worded(part(command === 'analyze' ? 'server.run.analyzing' : 'server.run.applying', { label: this.adapter.label })),
      refused: 0, turns: null, usage_usd: null, pid: null,
    };
    const current: Active = { workspace, run, handle: null, stopRequested: null, terminal: false, gate: null, accepted: [], steps: [], stepCount: 0, writes: Promise.resolve(), done, resolveDone };
    active = current;
    recent.delete(recentKey(workspace, uid));
    setAnalysisRunning(workspace, uid, true);
    runsChanged(workspace);
    const release = () => {
      void releaseLease(workspace);
      if (active === current) active = null;
      setAnalysisRunning(workspace, uid, false);
      resolveDone();
      runsChanged(workspace);
      startNext();
    };
    try {
      // A queued run comes here on its own: an app update may have begun while it waited.
      if (queued) refuseWhileUpdating();
      // Changes to this update already under way finish first; new ones see the run and wait for it.
      await new ContextUpdateService().settled(uid);
      // The workspace's run lease, checked and taken in one step across dashboards (#585): no other dashboard starts a
      // run here until this one has ended and everything it started is gone.
      const refused = await acquireLease(workspace, uid, async () => {
        const orphan = await this.orphan(workspace);
        return orphan ? orphan.update_id : (await taskRunElsewhere?.(workspace)) ?? null;
      });
      if (refused) throw httpError(409, `A run${refused.holder ? ` (${refused.holder})` : ''} may still be going in this workspace, from another dashboard or from before a restart. Wait for it to end first.`);
      const before = await this.updateStatus(workspace, uid);
      if (before === null) throw httpError(404, `Context update not found: ${uid}`);
      if (!allowedStatus.includes(before)) throw httpError(409, `Cannot ${command} while the update is "${before}"`);
      await new ContextUpdateService().runPreflight(uid, command);
      const targets = command === 'apply' ? await this.acceptedTargets(workspace, uid) : [];
      if (command === 'apply' && targets.length === 0) throw httpError(409, 'Nothing to apply: no accepted change writes a file');
      const check = await this.adapter.status(workspace);
      if (check.problems.length) throw httpError(409, check.problems[0]!.message);
      // Started for an account the user confirmed (hands-off analysis): only with that same account, in that folder.
      if (expect !== undefined && expect !== accountFingerprint(check)) {
        throw Object.assign(httpError(409, 'Another account is signed in to the background runner now. Confirm the new account before analyses start by themselves again.'), { details: { code: 'runner_account_changed' } });
      }
      // Checked again right before launch: the update may have changed during the checks.
      const now = await this.updateStatus(workspace, uid);
      if (now === null || !allowedStatus.includes(now)) throw httpError(409, now === null ? `Context update not found: ${uid}` : `Cannot ${command} while the update is "${now}"`);
      await this.record(current);
      await writeRunnerSettings(workspace);
      const gate = command === 'apply' ? await writeApprovalGate(workspace, uid, targets.map((t) => t.target)) : undefined;
      current.gate = gate ?? null;
      current.accepted = targets;
      if (current.stopRequested) {
        await this.finish(current, { exit_code: null, result: null, stderr: '', stopped: current.stopRequested });
        return current.run;
      }
      const prompt = command === 'analyze' ? `/gtd-context-analyze ${uid}` : `/gtd-context-apply ${uid}`;
      // Under the workspace lease (#585): it must still be ours, and the process goes into it at once.
      // The handle is kept the moment the process exists: a failure after that is never taken for "not launched".
      await launchUnderLease(workspace, () => {
        current.handle = this.adapter.start(workspace, prompt, (outcome) => {
          void this.finish(current, { ...outcome, stopped: outcome.stopped ?? current.stopRequested ?? undefined });
        }, gate, (step) => {
          if (current.terminal) return;
          current.stepCount += 1;
          current.steps = [...current.steps.slice(1 - KEEP_STEPS), step];
        }, check.launch_key);
        return current.handle;
      }, (h) => h.pid);
      if (!current.handle) throw httpError(500, 'The run did not start.');
      if (!current.terminal) {
        current.run = { ...current.run, pid: current.handle.pid };
        await this.record(current).catch(() => {});
      }
      // Stop or shutdown asked for while the process was starting: end it now.
      if (current.stopRequested) void current.handle.stop(current.stopRequested);
    } catch (err) {
      // Launched, but something after it failed: stopped, and the slot, the gate and the lease stay until its end is
      // handled (finish), with everything it started confirmed gone.
      if (current.handle) {
        current.stopRequested ??= 'cancelled';
        void current.handle.stop('cancelled');
        throw err;
      }
      if (current.gate) await removeApprovalGate(current.gate);
      release();
      throw err;
    }
    // Answered as `get` would: a run this dashboard owns comes with its steps (none yet), so the page offers Stop.
    return active === current && current.run.status === 'running'
      ? { ...current.run, steps: [...current.steps], step_count: current.stepCount }
      : current.run;
  }

  /** Records how a run ended. A failed save never crashes the dashboard: the outcome stays in memory until then. */
  private async finish(current: Active, outcome: RunOutcome): Promise<void> {
    current.terminal = true;
    try {
      const status = await this.updateStatus(current.workspace, current.run.update_id).catch(() => null);
      const apply = current.run.command === 'apply'
        ? { not_applied: await this.notApplied(current.workspace, current.run.update_id, current.accepted), refused_writes: current.gate ? (await readGateLog(current.gate.log)).refused : [] }
        : undefined;
      current.run = { ...current.run, ...explainOutcome(outcome, status, current.run.command, apply), ended_at: new Date().toISOString() };
      recent.set(recentKey(current.workspace, current.run.update_id), current.run);
      await this.record(current);
      if (current.run.status !== 'running' && current.run.status !== 'queued') {
        const finished: RunFinished = { workspace: current.workspace, update_id: current.run.update_id, command: current.run.command, status: current.run.status };
        runEvents.emit('finished', finished);
      }
    } catch (err) {
      console.error(`Could not save how the run of ${current.run.update_id} ended: ${(err as Error).message}`);
    } finally {
      // Not confirmed gone (#585): the slot and the gate stay until it is, so no other run starts beside what is left.
      // Checked again until then; a dashboard that stops does not wait.
      let left = false;
      if (outcome.cleanup === 'uncertain') {
        while (current.handle?.alive?.() && !closing) await new Promise((r) => setTimeout(r, 2_000));
        left = current.handle?.alive?.() ?? false;
      }
      // Given back only once everything is gone; kept on disk when the dashboard stops before that (its group is probed).
      await releaseLease(current.workspace, left);
      if (current.gate) await removeApprovalGate(current.gate);
      if (active === current) active = null;
      setAnalysisRunning(current.workspace, current.run.update_id, false);
      current.resolveDone();
      runsChanged(current.workspace);
      // However it ended (done, failed, stopped, timed out), the next one in line goes.
      startNext();
    }
  }

  async cancel(id: string): Promise<AgentRun> {
    const workspace = workspaceService.getWorkspacePath();
    // A queued run leaves the line; it never started, so nothing else changes.
    const index = queue.findIndex((q) => q.workspace === workspace && q.run.update_id === updateId(id));
    if (index >= 0) {
      const [entry] = queue.splice(index, 1);
      // Kept like a dropped run (in memory only), so another page that saw it waiting can say what became of it.
      const removed: AgentRun = { ...entry!.run, status: 'cancelled', not_started: true, ended_at: new Date().toISOString(), ...worded(part('server.run.removedFromQueue')) };
      recent.set(recentKey(workspace, removed.update_id), removed);
      runsChanged(workspace);
      return removed;
    }
    if (!active || active.workspace !== workspace || active.run.update_id !== updateId(id)) throw httpError(409, 'Nothing is running for this update');
    const current = active;
    current.stopRequested ??= 'cancelled';
    // Before launch the start sees the request and never launches; after launch the process tree is ended.
    if (current.handle) await current.handle.stop('cancelled');
    await Promise.race([current.done, new Promise((r) => setTimeout(r, KILL_GRACE_MS * 2.5))]);
    return current.run;
  }

  /** Ends a running analysis when the server shuts down, and waits (bounded) for it and its record. */
  static async stopAll(): Promise<void> {
    // Nothing waiting starts while the dashboard stops; the queue is in memory only anyway.
    closing = true;
    queue.length = 0;
    try {
      await stopTaskRun?.();
      const current = active;
      if (!current) return;
      current.stopRequested ??= 'shutdown';
      await current.handle?.stop('shutdown');
      await Promise.race([current.done, new Promise((r) => setTimeout(r, KILL_GRACE_MS * 2.5))]);
    } finally {
      queue.length = 0;
      closing = false;
    }
  }
}

