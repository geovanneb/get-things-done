import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawn } from 'node:child_process';
import type { EventEmitter } from 'node:events';
import { findCommand } from './aiToolDetection';
import { BILLING_OVERRIDES as CLAUDE_BILLING, runnerEnv } from './agentRunner';
import { ASSISTANTS, FOLDERS, withChosenFolder, type AssistantId } from './assistantAccountFolder';
import { BILLING_OVERRIDES as CODEX_BILLING, codexChosenEnv } from './chat/codex';
import { COPILOT_STRIPPED, copilotStripped } from './chat/copilot';
import { encodePowerShell, escapeSingleQuoted } from '../utils/assistantCommand';

/**
 * "Open Claude Code in this folder" (#522): the fix for a problem the dashboard must not answer itself, such as the
 * tool's own "trust this folder" question. It opens the system's terminal in the workspace folder with the assistant
 * started under the same account the dashboard uses (the config folder chosen in Settings → Assistant accounts), so
 * the user only answers the tool's question there. Nothing here writes the tool's settings.
 *
 * - One plan (terminalPlan) decides the program (its full path, as the dashboard starts it), the folder (the server's
 *   open workspace, never a path from the request), the account folder variable (set, or cleared for the default) and
 *   the variables cleared because the dashboard does not pass them on. The window and the command to copy are both
 *   written from it, and both stop when the workspace folder cannot be entered.
 * - Only names and paths are ever written: never a variable's value. When the dashboard's own sign-in comes from such a
 *   variable in its environment, a terminal could not use the same sign-in, so nothing is opened or offered.
 * - macOS: a small script in a private temporary folder, opened with /usr/bin/open -a Terminal (no Automation
 *   permission). The script deletes itself when it starts; the folder is also removed a while later.
 * - Windows: the system's own cmd.exe and powershell.exe by full path, started in the system folder (never the
 *   workspace, which could hold a program of the same name); the script, passed as -EncodedCommand, enters the
 *   workspace itself and stops when it cannot.
 * - Linux: the first terminal of x-terminal-emulator, gnome-terminal, konsole, xfce4-terminal and xterm that shows the
 *   script started (it leaves a mark in its private folder). One that ends with an error, or shows nothing in time,
 *   counts as not opened; when none opens, the page shows the command to copy.
 */

const PROGRAMS: Record<AssistantId, { command: string; label: string }> = {
  'claude-code': { command: 'claude', label: 'Claude Code' },
  codex: { command: 'codex', label: 'OpenAI Codex' },
  copilot: { command: 'copilot', label: 'GitHub Copilot' },
};

/** Opens a program and resolves once it exited with 0 (macOS `open`, Windows `cmd /c start`). */
export type Opener = (file: string, args: string[], options: { cwd: string; env: NodeJS.ProcessEnv }) => Promise<void>;
/** Starts a terminal emulator that may keep running (Linux): its process events tell whether it ended early. */
export type Spawner = (file: string, args: string[], options: { cwd: string; env: NodeJS.ProcessEnv }) => EventEmitter & { unref?: () => void };

export interface TerminalDeps {
  platform: NodeJS.Platform;
  /** The full path of a program, or null when it is not on this computer. */
  binary: (command: string) => string | null;
  /** The environment the dashboard starts this assistant with. Throws (409) when the chosen account cannot be used. */
  env: (id: AssistantId) => NodeJS.ProcessEnv;
  open: Opener;
  spawn: Spawner;
  tmpdir: () => string;
  now: () => number;
  /** Windows: `%SystemRoot%`, where cmd.exe and powershell.exe are taken from. */
  systemRoot: () => string | undefined;
  /** Linux: how long a terminal has to show that the script started. */
  startTimeoutMs: number;
}

export type OpenTerminalResult =
  | { opened: true; assistant: AssistantId; command: string }
  /** Nothing opened: no terminal was found or none started. The page shows `command` to copy. */
  | { opened: false; assistant: AssistantId; reason: 'no_terminal' | 'failed'; command: string };

/** For tests and browser checks only: replace the system opener and spawner, so no real window opens. */
export const terminalHooks: { open?: Opener; spawn?: Spawner } = {};

/** The temporary script is removed after this long even when the terminal never ran it. */
const CLEANUP_MS = 10 * 60 * 1000;
/** A second click within this time opens no second window. */
const COOLDOWN_MS = 3_000;
const LINUX_TERMINALS: { command: string; args: (script: string) => string[] }[] = [
  { command: 'x-terminal-emulator', args: (s) => ['-e', s] },
  { command: 'gnome-terminal', args: (s) => ['--', s] },
  { command: 'konsole', args: (s) => ['-e', s] },
  { command: 'xfce4-terminal', args: (s) => ['-x', s] },
  { command: 'xterm', args: (s) => ['-e', s] },
];
const MARK = 'started';

function refused(status: number, message: string): Error {
  return Object.assign(new Error(message), { statusCode: status });
}

/**
 * Said when the dashboard's sign-in comes from its own environment, which a terminal window would not have. Copilot
 * offers no choice of account, so its way out is another.
 */
export function inheritedSignInMessage(label: string): string {
  if (label === PROGRAMS.copilot.label) return 'The dashboard signs in to GitHub Copilot through a setting in its own environment, so a terminal window would sign in differently. Start the dashboard without that setting, or open Copilot yourself.';
  return `The dashboard signs in to ${label} through a setting in its own environment, so a terminal window would use a different sign-in. Choose an account in Settings → Assistant accounts, then try again.`;
}

export function terminalAssistant(value: unknown): AssistantId {
  if (value === undefined || value === null) return 'claude-code';
  if (typeof value !== 'string' || !ASSISTANTS.includes(value as AssistantId)) throw refused(400, `assistant must be one of: ${ASSISTANTS.join(', ')}.`);
  return value as AssistantId;
}

/**
 * The environment the dashboard starts each assistant with, account folder included (#505). Copilot: without the
 * provider settings the chat strips (copilotStripped), but without the chat's own read-only switches either.
 */
export function dashboardEnv(id: AssistantId): NodeJS.ProcessEnv {
  if (id === 'claude-code') return runnerEnv();
  if (id === 'codex') return codexChosenEnv();
  return withChosenFolder('copilot', copilotStripped(process.env));
}

/**
 * The variables the terminal must not keep, because the dashboard does not pass them on: the account folder variable
 * when the default is used, the sign-in overrides, the billing settings the dashboard always removes, and for Copilot
 * the provider settings. An empty value counts as not set: it is cleared too. Only names, never values.
 */
export function variablesToClear(id: AssistantId, env: NodeJS.ProcessEnv): string[] {
  const extra = id === 'claude-code' ? CLAUDE_BILLING : id === 'codex' ? CODEX_BILLING : COPILOT_STRIPPED.names;
  const names = [FOLDERS[id].envVar, ...FOLDERS[id].authOverrides, ...extra];
  return [...new Set(names)].filter((name) => !env[name]);
}

/** A POSIX shell literal: single quotes, an apostrophe as '\''. Nothing inside is expanded. */
export function shellLiteral(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** A PowerShell literal: single quotes, every kind of single quote doubled (escapeSingleQuoted). */
export function powerShellLiteral(value: string): string {
  return `'${escapeSingleQuoted(value)}'`;
}

export interface ScriptPlan {
  workspace: string;
  /** The program to start: its full path. */
  bin: string;
  folderVar: string;
  /** The account folder to set; null leaves it to the default (it is then cleared, see `clear`). */
  folder: string | null;
  clear: string[];
  /** Variables cleared by the start of their name (Copilot's provider settings). */
  clearPrefixes: string[];
  label: string;
}

/**
 * Everything the window and the copied command do, decided once. Refused: not installed (409), an account that cannot
 * be used (409), and a dashboard whose sign-in comes from a variable in its own environment (409).
 */
export function terminalPlan(id: AssistantId, workspace: string, d: Pick<TerminalDeps, 'binary' | 'env'>): ScriptPlan {
  const { command, label } = PROGRAMS[id];
  const bin = d.binary(command);
  if (!bin) throw refused(409, `${label} is not installed on this computer.`);
  const env = d.env(id);
  // An empty value signs in to nothing: only a value counts.
  if (FOLDERS[id].authOverrides.some((name) => env[name])) throw refused(409, inheritedSignInMessage(label));
  const folderVar = FOLDERS[id].envVar;
  return {
    // An empty folder variable is the default, as for the tool: then it is cleared, never kept from the terminal.
    workspace, bin, folderVar, folder: env[folderVar] || null, clear: variablesToClear(id, env),
    clearPrefixes: id === 'copilot' ? [...COPILOT_STRIPPED.prefixes] : [], label,
  };
}

/**
 * The shell script both the window and the copied command run, under /bin/sh: enter the folder or stop, set the
 * account, give the assistant the terminal as its input (it was started through a pipe), start it.
 */
export function shellScript(plan: ScriptPlan): string {
  return [
    `cd -- ${shellLiteral(plan.workspace)} || exit 1`,
    ...(plan.clear.length ? [`unset ${plan.clear.join(' ')}`] : []),
    ...plan.clearPrefixes.map((p) => `for v in $(env | sed -n 's/^\\(${p}[A-Za-z0-9_]*\\)=.*/\\1/p'); do unset "$v"; done`),
    ...(plan.folder ? [`export ${plan.folderVar}=${shellLiteral(plan.folder)}`] : []),
    // One compound command, read whole before it runs: /bin/sh reads this script from a pipe, line by line, so input
    // switched to the terminal on a line of its own would make the shell read what follows from the user's typing.
    // The terminal by its own name (`tty` of standard error, for example /dev/ttys003) before /dev/tty: on macOS a tool
    // built on Bun, such as Claude Code, stops at once with "EINVAL: invalid argument, kqueue" when its input is
    // /dev/tty, so it never reaches its first question. /dev/tty stays as the fallback, then the input as it is.
    `if t=$(tty 0<&2 2>/dev/null); then exec ${shellLiteral(plan.bin)} <"$t"; elif true 2>/dev/null </dev/tty; then exec ${shellLiteral(plan.bin)} </dev/tty; else exec ${shellLiteral(plan.bin)}; fi`,
    '',
  ].join('\n');
}

/**
 * The copied command (macOS, Linux): the script as base64, decoded and run by /bin/sh. Whatever the user's shell
 * (sh, bash, zsh, fish), it only reads plain words and one single-quoted run of base64 letters, and the user's own
 * shell keeps its folder and settings.
 */
export function posixCommand(plan: ScriptPlan): string {
  return `printf '%s' '${Buffer.from(shellScript(plan), 'utf-8').toString('base64')}' | base64 --decode | /bin/sh`;
}

/** The file a terminal opens on macOS and Linux: it marks that it started, removes itself, then runs the copied command. */
export function posixScript(plan: ScriptPlan): string {
  return [
    '#!/bin/sh',
    `# Opened by Get Things Done: ${plan.label} in the workspace folder, with the account the dashboard uses.`,
    `: > "\${0%/*}/${MARK}"`,
    'rm -f -- "$0"',
    posixCommand(plan),
    '',
  ].join('\n');
}

/** The PowerShell script on Windows, for the window and the copied command: it stops at the first error, entering the folder too. */
export function powerShellScript(plan: ScriptPlan): string {
  return [
    `$ErrorActionPreference = 'Stop'`,
    `Set-Location -LiteralPath ${powerShellLiteral(plan.workspace)}`,
    ...plan.clear.map((name) => `Remove-Item -LiteralPath 'Env:${name}' -ErrorAction SilentlyContinue`),
    ...plan.clearPrefixes.map((p) => `Get-ChildItem Env: | Where-Object { $_.Name -like '${p}*' } | ForEach-Object { Remove-Item -LiteralPath ('Env:' + $_.Name) }`),
    ...(plan.folder ? [`$env:${plan.folderVar} = ${powerShellLiteral(plan.folder)}`] : []),
    `& ${powerShellLiteral(plan.bin)}`,
  ].join('; ');
}

/**
 * The command to copy for this system, from the same plan as the window. Windows: the same encoded script, in a
 * PowerShell of its own, so the session it is pasted into keeps its folder, settings and sign-in.
 */
export function planCommand(plan: ScriptPlan, platform: NodeJS.Platform): string {
  return platform === 'win32' ? `powershell -NoProfile -EncodedCommand ${encodePowerShell(powerShellScript(plan))}` : posixCommand(plan);
}

/**
 * Windows: the system folder, from `%SystemRoot%` when it is a plain absolute path (a drive, then letters, digits,
 * spaces and `._-()`), else C:\Windows. Nothing from the workspace takes part.
 */
export function windowsSystem(root: string | undefined): { cmd: string; powershell: string; cwd: string } {
  const base = root && /^[A-Za-z]:\\[A-Za-z0-9 ._()\\-]*$/.test(root) && !root.includes('..') ? root.replace(/\\+$/, '') : 'C:\\Windows';
  const system32 = path.win32.join(base, 'System32');
  return { cmd: path.win32.join(system32, 'cmd.exe'), powershell: path.win32.join(system32, 'WindowsPowerShell', 'v1.0', 'powershell.exe'), cwd: system32 };
}

export const systemOpener: Opener = (file, args, { cwd, env }) => new Promise<void>((resolve, reject) => {
  let child: ReturnType<typeof spawn>;
  try { child = spawn(file, args, { cwd, env, stdio: 'ignore', windowsHide: true }); } catch (err) { reject(err as Error); return; }
  child.once('error', reject);
  child.once('exit', (code) => (code === 0 ? resolve() : reject(new Error(`${path.basename(file)} ended with ${code}`))));
});

export const systemSpawner: Spawner = (file, args, { cwd, env }) => spawn(file, args, { cwd, env, stdio: 'ignore', detached: true });

const defaultDeps = (): TerminalDeps => ({
  platform: process.platform,
  binary: (command) => findCommand(command),
  env: dashboardEnv,
  open: (...args) => (terminalHooks.open ?? systemOpener)(...args),
  spawn: (...args) => (terminalHooks.spawn ?? systemSpawner)(...args),
  tmpdir: () => os.tmpdir(),
  now: () => Date.now(),
  systemRoot: () => process.env['SystemRoot'] ?? process.env['windir'],
  startTimeoutMs: 5_000,
});

/** The command to run by hand (Details, and when no terminal opens): the same plan as the window. */
export function terminalCommand(id: AssistantId, workspace: string, deps: Partial<TerminalDeps> = {}): string {
  const d = { ...defaultDeps(), ...deps };
  return planCommand(terminalPlan(id, workspace, d), d.platform);
}

let lastOpened = 0;
/** For tests: the next click is not held back by the one before. */
export function resetTerminalCooldown(): void {
  lastOpened = 0;
}

async function scriptFile(tmp: string, name: string, content: string): Promise<{ file: string; mark: string; remove: () => Promise<void> }> {
  const dir = await fsp.mkdtemp(path.join(tmp, 'gtd-terminal-'));
  await fsp.chmod(dir, 0o700);
  const file = path.join(dir, name);
  const mark = path.join(dir, MARK);
  const remove = async () => {
    await fsp.unlink(file).catch(() => {});
    await fsp.unlink(mark).catch(() => {});
    await fsp.rmdir(dir).catch(() => {});
  };
  try {
    await fsp.writeFile(file, content, { mode: 0o700, flag: 'wx' });
  } catch (err) {
    await remove();
    throw err;
  }
  return { file, mark, remove };
}

/**
 * Whether a terminal started the script: its mark appears in time. A launcher that fails to start, or ends with an
 * error before the mark (no display, for example), did not open a window.
 */
function started(child: EventEmitter, mark: string, timeoutMs: number): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    let done = false;
    const finish = (ok: boolean) => {
      if (done) return;
      done = true;
      clearInterval(poll);
      clearTimeout(limit);
      child.removeListener('error', failed);
      child.removeListener('exit', exited);
      resolve(ok);
    };
    const failed = () => finish(false);
    const exited = (code: number | null) => { if (fs.existsSync(mark)) finish(true); else if (code !== 0) finish(false); };
    const poll = setInterval(() => { if (fs.existsSync(mark)) finish(true); }, 50);
    const limit = setTimeout(() => finish(fs.existsSync(mark)), timeoutMs);
    child.once('error', failed);
    child.on('exit', exited);
  });
}

/**
 * Opens the assistant in a terminal at `workspace` (the server's open workspace), with the dashboard's account.
 * Refused as terminalPlan says, when the workspace folder is gone (409), and right after another window (429).
 */
export async function openAssistantTerminal(id: AssistantId, workspace: string, deps: Partial<TerminalDeps> = {}): Promise<OpenTerminalResult> {
  const d = { ...defaultDeps(), ...deps };
  const stat = await fsp.stat(workspace).catch(() => null);
  if (!path.isAbsolute(workspace) || !stat?.isDirectory()) throw refused(409, 'The workspace folder cannot be found.');
  const plan = terminalPlan(id, workspace, d);
  const env = d.env(id);
  const command = planCommand(plan, d.platform);
  const now = d.now();
  if (now - lastOpened < COOLDOWN_MS) throw refused(429, 'A terminal window was opened a moment ago.');
  lastOpened = now;
  const failed = (reason: 'no_terminal' | 'failed'): OpenTerminalResult => { lastOpened = 0; return { opened: false, assistant: id, reason, command }; };
  const program = PROGRAMS[id].command;

  if (d.platform === 'win32') {
    const system = windowsSystem(d.systemRoot());
    try {
      await d.open(system.cmd, ['/c', 'start', '', system.powershell, '-NoExit', '-NoProfile', '-EncodedCommand', encodePowerShell(powerShellScript(plan))], { cwd: system.cwd, env });
      return { opened: true, assistant: id, command };
    } catch {
      return failed('failed');
    }
  }

  if (d.platform === 'darwin') {
    const script = await scriptFile(d.tmpdir(), `open-${program}.command`, posixScript(plan));
    try {
      await d.open('/usr/bin/open', ['-a', 'Terminal', script.file], { cwd: workspace, env });
    } catch {
      await script.remove();
      return failed('failed');
    }
    setTimeout(() => void script.remove(), CLEANUP_MS).unref();
    return { opened: true, assistant: id, command };
  }

  const terminals = LINUX_TERMINALS.flatMap((t) => { const found = d.binary(t.command); return found ? [{ file: found, args: t.args }] : []; });
  if (!terminals.length) return failed('no_terminal');
  for (const terminal of terminals) {
    const script = await scriptFile(d.tmpdir(), `open-${program}.sh`, posixScript(plan));
    let ok = false;
    try {
      const child = d.spawn(terminal.file, terminal.args(script.file), { cwd: workspace, env });
      ok = await started(child, script.mark, d.startTimeoutMs);
      child.unref?.();
    } catch { /* not started */ }
    // The script removes itself once it runs; its mark and folder go now, opened or not.
    await script.remove();
    if (ok) return { opened: true, assistant: id, command };
  }
  return failed('no_terminal');
}
