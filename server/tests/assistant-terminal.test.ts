import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { EventEmitter } from 'node:events';
import { spawnSync } from 'node:child_process';
import type { AddressInfo } from 'node:net';
import express from 'express';
import type { Opener, ScriptPlan, Spawner, TerminalDeps } from '../src/services/assistantTerminal';
import {
  dashboardEnv, inheritedSignInMessage, openAssistantTerminal, planCommand, posixCommand, posixScript, powerShellLiteral,
  powerShellScript, resetTerminalCooldown, shellLiteral, shellScript, terminalAssistant, terminalCommand, terminalHooks, terminalPlan,
  variablesToClear, windowsSystem,
} from '../src/services/assistantTerminal';
import { encodePowerShell } from '../src/utils/assistantCommand';
import { findCommand } from '../src/services/aiToolDetection';
import { copilotEnv } from '../src/services/chat/copilot';

// A fictional home: the saved account choice is read from here, never from the real one.
const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gtd-terminal-home-')));
process.env['HOME'] = home;
process.env['USERPROFILE'] = home;
for (const name of ['CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'COPILOT_HOME', 'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_OAUTH_REFRESH_TOKEN', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'GH_TOKEN', 'GITHUB_TOKEN', 'COPILOT_GITHUB_TOKEN', 'CODEX_ACCESS_TOKEN']) delete process.env[name];
// Also on exit: when the test files share one process, after-hooks of the last test may not run.
const removeHome = () => fs.rmSync(home, { recursive: true, force: true });
test.after(removeHome);
process.on('exit', removeHome);

const decode = (encoded: string) => Buffer.from(encoded, 'base64').toString('utf16le');
/** A folder name with everything a shell could read as code: command substitution, quotes, apostrophes, spaces. */
const NASTY = `Fictional $(touch PWNED) "quoted" it's \`id\` ; & | 100% {x}`;
/** The script a copied macOS/Linux command runs, decoded from it. */
function copied(command: string): string {
  const match = /^printf '%s' '([A-Za-z0-9+/=]+)' \| base64 --decode \| \/bin\/sh$/.exec(command);
  assert.ok(match, `the copied command has the expected form: ${command}`);
  return Buffer.from(match![1], 'base64').toString('utf-8');
}
const status = (code: number) => (err: { statusCode?: number }) => err.statusCode === code;
const posix = process.platform !== 'win32';

interface Call { file: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv; script: string | null; mode: number | null; dirMode: number | null }

function record(file: string, args: string[], options: { cwd: string; env: NodeJS.ProcessEnv }): Call {
  const scriptPath = args.find((a) => /\.(command|sh)$/.test(a)) ?? null;
  const stat = scriptPath ? fs.statSync(scriptPath) : null;
  return {
    file, args, ...options, script: scriptPath ? fs.readFileSync(scriptPath, 'utf-8') : null,
    mode: stat ? stat.mode & 0o777 : null, dirMode: scriptPath ? fs.statSync(path.dirname(scriptPath)).mode & 0o777 : null,
  };
}

/** An opener that records what it was asked to start, and the script it would run, instead of opening a window. */
function recorder(fail: (file: string) => boolean = () => false): { open: Opener; calls: Call[] } {
  const calls: Call[] = [];
  const open: Opener = async (file, args, options) => {
    calls.push(record(file, args, options));
    if (fail(file)) throw new Error('fictional failure');
  };
  return { open, calls };
}

/**
 * Terminal emulators as process events (Linux): after it starts, each one writes the script's mark (a window ran
 * it), ends with an error, shows nothing, or cannot start at all.
 */
function emulators(behaviour: (file: string) => 'starts' | 'exit1' | 'silent' | 'error'): { spawn: Spawner; calls: Call[] } {
  const calls: Call[] = [];
  const spawn: Spawner = (file, args, options) => {
    calls.push(record(file, args, options));
    const child = new EventEmitter();
    const script = args.find((a) => a.endsWith('.sh'))!;
    const what = behaviour(file);
    setImmediate(() => {
      if (what === 'error') { child.emit('error', new Error('spawn ENOENT')); return; }
      child.emit('spawn');
      if (what === 'exit1') child.emit('exit', 1);
      if (what === 'starts') { fs.writeFileSync(path.join(path.dirname(script), 'started'), ''); child.emit('exit', 0); }
    });
    return child;
  };
  return { spawn, calls };
}

async function folders(t: { after: (fn: () => Promise<void>) => void }) {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'gtd-terminal-test-'));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const workspace = path.join(root, NASTY);
  const tmp = path.join(root, 'tmp');
  await fsp.mkdir(workspace);
  await fsp.mkdir(tmp);
  return { root, workspace, tmp };
}

const TEAM = `/Users/fictional/.claude-it's work`;
function deps(tmp: string, open: Opener, over: Partial<TerminalDeps> = {}): Partial<TerminalDeps> {
  return {
    platform: 'darwin', binary: (c) => `/fictional/bin/${c}`, env: () => ({ PATH: '/usr/bin', CLAUDE_CONFIG_DIR: TEAM }),
    open, tmpdir: () => tmp, now: () => 1_000_000, startTimeoutMs: 300, ...over,
  };
}

const plan = (over: Partial<ScriptPlan> = {}): ScriptPlan => ({
  workspace: '/Users/fictional/Work space', bin: '/usr/local/bin/claude', folderVar: 'CLAUDE_CONFIG_DIR', folder: '/Users/fictional/.claude-team',
  clear: ['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY'], clearPrefixes: [], label: 'Claude Code', ...over,
});

/** A fake assistant that writes where it runs and what its environment says. */
async function fakeAssistant(dir: string): Promise<string> {
  const bin = path.join(dir, `fake claude it's $(touch PWNED)`);
  await fsp.writeFile(bin, [
    '#!/bin/sh',
    'printf \'%s\\n%s\\n%s\\n%s\\n%s\\n\' "$(pwd -P)" "${CLAUDE_CONFIG_DIR-unset}" "${ANTHROPIC_API_KEY-unset}" "${CLAUDE_CODE_OAUTH_TOKEN-unset}" "${COPILOT_PROVIDER_BASE_URL-unset}" > "$GTD_TEST_OUT"',
    '',
  ].join('\n'), { mode: 0o755 });
  return bin;
}

test('literals: POSIX and PowerShell take the text exactly, whatever quotes it holds', () => {
  assert.equal(shellLiteral(`it's $(x)`), `'it'\\''s $(x)'`);
  assert.equal(powerShellLiteral(`it's ‘a’ $(x) "b"`), `'it''s ‘‘a’’ $(x) "b"'`);
  assert.equal(decode(encodePowerShell('Set-Location ‘x’')), 'Set-Location ‘x’', 'UTF-16 code units as they are');
  assert.match(encodePowerShell(`'; calc; '`), /^[A-Za-z0-9+/=]+$/, 'only base64 letters reach the calling shell');
});

test('the window and the copied command come from one plan: full program path, account folder, clearing, stop on cd', () => {
  const script = [
    `cd -- '/Users/fictional/Work space' || exit 1`,
    'unset CLAUDE_CODE_OAUTH_TOKEN ANTHROPIC_API_KEY',
    `export CLAUDE_CONFIG_DIR='/Users/fictional/.claude-team'`,
    `if t=$(tty 0<&2 2>/dev/null); then exec '/usr/local/bin/claude' <"$t"; elif true 2>/dev/null </dev/tty; then exec '/usr/local/bin/claude' </dev/tty; else exec '/usr/local/bin/claude'; fi`,
    '',
  ].join('\n');
  assert.equal(shellScript(plan()), script);
  const line = posixCommand(plan());
  assert.equal(copied(line), script, 'Copy decodes to the script, run by /bin/sh');
  assert.equal(posixScript(plan()), [
    '#!/bin/sh',
    '# Opened by Get Things Done: Claude Code in the workspace folder, with the account the dashboard uses.',
    ': > "${0%/*}/started"',
    'rm -f -- "$0"',
    line,
    '',
  ].join('\n'), 'the window runs the very line Copy gives');
  assert.equal(planCommand(plan(), 'linux'), line);
  // fish (and any shell) reads it literally: fixed words, and base64 letters inside single quotes.
  assert.match(line, /^printf '%s' '[A-Za-z0-9+/=]+' \| base64 --decode \| \/bin\/sh$/);
  assert.ok(!shellScript(plan({ folder: null, clear: ['CLAUDE_CONFIG_DIR'] })).includes('export '), 'the default sets no folder');
  const windows = plan({ workspace: `C:\\Users\\Fictional\\It's & 100%`, bin: 'C:\\Tools\\claude.exe' });
  const ps = powerShellScript(windows);
  assert.equal(ps, [
    `$ErrorActionPreference = 'Stop'`,
    `Set-Location -LiteralPath 'C:\\Users\\Fictional\\It''s & 100%'`,
    `Remove-Item -LiteralPath 'Env:CLAUDE_CODE_OAUTH_TOKEN' -ErrorAction SilentlyContinue`,
    `Remove-Item -LiteralPath 'Env:ANTHROPIC_API_KEY' -ErrorAction SilentlyContinue`,
    `$env:CLAUDE_CONFIG_DIR = '/Users/fictional/.claude-team'`,
    `& 'C:\\Tools\\claude.exe'`,
  ].join('; '));
  const pasted = planCommand(windows, 'win32');
  assert.match(pasted, /^powershell -NoProfile -EncodedCommand [A-Za-z0-9+/=]+$/, 'Windows Copy runs in a PowerShell of its own');
  assert.equal(decode(pasted.split(' ').pop()!), ps, 'the same script as the window');
  assert.ok(ps.indexOf('Set-Location') < ps.indexOf('& '), 'the folder is entered (or the script stops) before the program starts');
});

test('what is cleared: everything the dashboard does not pass on, never a value', () => {
  const named = variablesToClear('claude-code', { CLAUDE_CONFIG_DIR: '/h/.claude-team', PATH: '/usr/bin' });
  for (const name of ['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL', 'CLAUDE_CODE_USE_BEDROCK']) assert.ok(named.includes(name), name);
  assert.ok(!named.includes('CLAUDE_CONFIG_DIR'), 'the chosen folder is set, not cleared');
  assert.ok(variablesToClear('claude-code', {}).includes('CLAUDE_CONFIG_DIR'), 'the default clears a folder set in the terminal');
  assert.ok(variablesToClear('codex', {}).includes('OPENAI_API_KEY') && variablesToClear('codex', {}).includes('CODEX_HOME'));
  assert.ok(variablesToClear('copilot', {}).includes('COPILOT_PROVIDERS_CONFIG'));
  const empty = variablesToClear('claude-code', { CLAUDE_CONFIG_DIR: '', CLAUDE_CODE_OAUTH_TOKEN: '' });
  assert.ok(empty.includes('CLAUDE_CONFIG_DIR') && empty.includes('CLAUDE_CODE_OAUTH_TOKEN'), 'an empty value counts as not set, and is cleared');
  assert.equal(terminalPlan('claude-code', '/w', { binary: () => '/b/claude', env: () => ({ CLAUDE_CONFIG_DIR: '' }) }).folder, null, 'an empty folder is the default');
});

test('a sign-in the dashboard takes from its own environment cannot be reproduced: nothing opens, no command, no secret', async (t) => {
  resetTerminalCooldown();
  const { workspace, tmp } = await folders(t);
  const { open, calls } = recorder();
  const secret = 'fictional-oauth-secret';
  const env = () => ({ PATH: '/usr/bin', CLAUDE_CODE_OAUTH_TOKEN: secret });
  const refused = (err: Error & { statusCode?: number }) => err.statusCode === 409 && err.message === inheritedSignInMessage('Claude Code') && !err.message.includes(secret);
  await assert.rejects(openAssistantTerminal('claude-code', workspace, deps(tmp, open, { env })), refused);
  assert.throws(() => terminalCommand('claude-code', workspace, { binary: () => '/fictional/bin/claude', env }), refused);
  assert.throws(() => terminalPlan('copilot', workspace, { binary: () => '/fictional/bin/copilot', env: () => ({ GH_TOKEN: secret }) }),
    (err: Error & { statusCode?: number }) => err.statusCode === 409 && /Start the dashboard without that setting, or open Copilot yourself\.$/.test(err.message) && !err.message.includes('Settings'),
    'Copilot cannot choose an account: its way out is another');
  assert.equal(calls.length, 0);
  // An empty value signs in to nothing: not refused, and cleared in the terminal.
  const p = terminalPlan('claude-code', workspace, { binary: () => '/fictional/bin/claude', env: () => ({ CLAUDE_CODE_OAUTH_TOKEN: '' }) });
  assert.ok(p.clear.includes('CLAUDE_CODE_OAUTH_TOKEN'));
  assert.ok(terminalPlan('copilot', workspace, { binary: () => '/fictional/bin/copilot', env: () => ({ GH_TOKEN: '' }) }).clear.includes('GH_TOKEN'));
  assert.deepEqual(fs.readdirSync(tmp), [], 'no script was written');
});

for (const shellPath of ['/bin/bash', '/bin/zsh']) {
  test(`the copied command, run by ${shellPath} with another account and overrides set, uses the dashboard's account`, { skip: !posix || !fs.existsSync(shellPath) }, async (t) => {
    const { root, workspace } = await folders(t);
    const bin = await fakeAssistant(root);
    const out = path.join(root, 'out.txt');
    const shell = (command: string) => spawnSync(shellPath, ['-c', command],
      { cwd: root, env: { PATH: '/usr/bin:/bin', GTD_TEST_OUT: out, ANTHROPIC_API_KEY: 'fictional-key', CLAUDE_CODE_OAUTH_TOKEN: 'fictional-token', CLAUDE_CONFIG_DIR: '/fictional-B' } });
    const result = () => { const r = fs.readFileSync(out, 'utf-8').split('\n').slice(0, 4); fs.rmSync(out); return r; };
    const unset = [fs.realpathSync(workspace), 'unset', 'unset', 'unset'];
    // The default, with the folder variable absent from the dashboard: the one the paste shell has is removed.
    assert.equal(shell(terminalCommand('claude-code', workspace, { platform: 'linux', binary: () => bin, env: () => ({ PATH: '/usr/bin' }) })).status, 0);
    assert.deepEqual(result(), unset, 'absent');
    // The default, exported empty in the dashboard (and an empty sign-in variable): the same.
    assert.equal(shell(terminalCommand('claude-code', workspace, { platform: 'linux', binary: () => bin, env: () => ({ CLAUDE_CONFIG_DIR: '', CLAUDE_CODE_OAUTH_TOKEN: '' }) })).status, 0);
    assert.deepEqual(result(), unset, 'exported empty');
    // A chosen folder: set, whatever the shell had.
    const folder = path.join(root, `.claude-${NASTY}`);
    assert.equal(shell(terminalCommand('claude-code', workspace, { platform: 'darwin', binary: () => bin, env: () => ({ CLAUDE_CONFIG_DIR: folder }) })).status, 0);
    assert.deepEqual(result(), [fs.realpathSync(workspace), folder, 'unset', 'unset']);
    assert.equal(fs.existsSync(path.join(root, 'PWNED')) || fs.existsSync(path.join(workspace, 'PWNED')), false, 'nothing in a name ran');
    // The folder is gone by the time it is pasted: it stops, the assistant does not start elsewhere.
    const gone = terminalCommand('claude-code', path.join(root, 'renamed since'), { platform: 'linux', binary: () => bin, env: () => ({}) });
    assert.notEqual(shell(gone).status, 0);
    assert.equal(fs.existsSync(out), false, 'the assistant did not start');
  });
}

test('Copilot: the provider settings the chat strips are stripped for the terminal too, with one shared rule', { skip: !posix }, async (t) => {
  const { root, workspace } = await folders(t);
  process.env['COPILOT_PROVIDERS_CONFIG'] = '/fictional/providers.json';
  process.env['COPILOT_PROVIDER_BASE_URL'] = 'https://provider.example.test';
  t.after(async () => { delete process.env['COPILOT_PROVIDERS_CONFIG']; delete process.env['COPILOT_PROVIDER_BASE_URL']; });
  const env = dashboardEnv('copilot');
  const chat = copilotEnv(process.env);
  for (const name of ['COPILOT_PROVIDERS_CONFIG', 'COPILOT_PROVIDER_BASE_URL']) {
    assert.equal(env[name], undefined, name);
    assert.equal(chat[name], undefined, `${name} (chat)`);
  }
  assert.equal(env['COPILOT_PLUGIN_DIR_ONLY'], undefined, 'the chat\'s own read-only switch is not forced on the user\'s session');
  const bin = await fakeAssistant(root);
  const p = terminalPlan('copilot', workspace, { binary: () => bin, env: () => env });
  assert.ok(p.clear.includes('COPILOT_PROVIDERS_CONFIG') && p.clearPrefixes.includes('COPILOT_PROVIDER_'));
  const out = path.join(root, 'out.txt');
  const run = spawnSync('/bin/sh', ['-c', posixCommand(p)], { env: { PATH: '/usr/bin:/bin', GTD_TEST_OUT: out, COPILOT_PROVIDER_BASE_URL: 'https://provider.example.test' } });
  assert.equal(run.status, 0, String(run.stderr));
  assert.equal(fs.readFileSync(out, 'utf-8').split('\n')[4], 'unset', 'a provider set in the terminal is cleared by its prefix');
  assert.ok(powerShellScript(p).includes(`$_.Name -like 'COPILOT_PROVIDER_*'`));
});

test('the macOS script runs as written: no injection from the folder names, and it removes itself', { skip: !posix }, async (t) => {
  const { root, workspace } = await folders(t);
  const bin = await fakeAssistant(root);
  const folder = path.join(root, `.claude-${NASTY}`);
  const dir = await fsp.mkdtemp(path.join(root, 'script-'));
  const file = path.join(dir, 'open-claude.command');
  await fsp.writeFile(file, posixScript(plan({ workspace, bin, folder })), { mode: 0o700 });
  const out = path.join(root, 'out.txt');
  const run = spawnSync('/bin/sh', [file], { cwd: root, env: { PATH: '/usr/bin:/bin', GTD_TEST_OUT: out, ANTHROPIC_API_KEY: 'fictional-key', CLAUDE_CODE_OAUTH_TOKEN: 'fictional-token', CLAUDE_CONFIG_DIR: '/elsewhere' } });
  assert.equal(run.status, 0, String(run.stderr));
  assert.deepEqual((await fsp.readFile(out, 'utf-8')).split('\n').slice(0, 4), [fs.realpathSync(workspace), folder, 'unset', 'unset']);
  assert.equal(fs.existsSync(path.join(root, 'PWNED')) || fs.existsSync(path.join(workspace, 'PWNED')), false, 'nothing in a name ran');
  assert.equal(fs.existsSync(file), false, 'the script is gone');
  assert.deepEqual(fs.readdirSync(dir), ['started'], 'only its mark is left, for the server to remove');
});

test('macOS: Terminal by full path opens a private script with the dashboard\'s account, without Automation', async (t) => {
  resetTerminalCooldown();
  const { workspace, tmp } = await folders(t);
  const { open, calls } = recorder();
  const result = await openAssistantTerminal('claude-code', workspace, deps(tmp, open));
  assert.equal(result.opened, true);
  assert.equal(calls.length, 1);
  const [call] = calls;
  assert.equal(call.file, '/usr/bin/open');
  assert.deepEqual(call.args.slice(0, 2), ['-a', 'Terminal']);
  assert.match(call.args[2], /gtd-terminal-[^/]+\/open-claude\.command$/);
  assert.ok(call.args[2].startsWith(tmp + path.sep), 'in the temporary folder');
  assert.equal(call.mode, 0o700);
  assert.equal(call.dirMode, 0o700);
  assert.equal(call.script!.split('\n')[4], result.command, 'the window runs exactly the line Copy gives');
  const inner = copied(result.command);
  assert.ok(inner.includes(`export CLAUDE_CONFIG_DIR=${shellLiteral(TEAM)}\n`));
  assert.ok(inner.includes(`cd -- ${shellLiteral(workspace)} || exit 1\n`));
  assert.ok(inner.includes(`then exec '/fictional/bin/claude' <"$t"; elif true 2>/dev/null </dev/tty; then exec '/fictional/bin/claude' </dev/tty; else exec '/fictional/bin/claude'; fi\n`), 'the terminal by its own name first');
  assert.ok(/^unset .*CLAUDE_CODE_OAUTH_TOKEN/m.test(inner));
  assert.ok(!call.script!.includes('hasTrustDialogAccepted'), 'the trust question is left to the tool');
});

test('Windows: the system\'s own cmd.exe and powershell.exe by full path, started in the system folder, never the workspace', async (t) => {
  resetTerminalCooldown();
  const { workspace, tmp } = await folders(t);
  const { open, calls } = recorder();
  const result = await openAssistantTerminal('codex', workspace, deps(tmp, open, {
    platform: 'win32', binary: () => 'C:\\Tools\\codex.exe', env: () => ({ CODEX_HOME: `C:\\Users\\Fictional\\.codex-it's` }), systemRoot: () => 'D:\\WinNT',
  }));
  assert.equal(result.opened, true);
  const [call] = calls;
  assert.equal(call.file, 'D:\\WinNT\\System32\\cmd.exe');
  assert.deepEqual(call.args.slice(0, 7), ['/c', 'start', '', 'D:\\WinNT\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', '-NoExit', '-NoProfile', '-EncodedCommand']);
  assert.equal(call.args.length, 8);
  assert.equal(call.cwd, 'D:\\WinNT\\System32', 'a trusted folder, not the workspace');
  assert.match(call.args[7], /^[A-Za-z0-9+/=]+$/);
  const script = decode(call.args[7]);
  assert.equal(result.command, `powershell -NoProfile -EncodedCommand ${call.args[7]}`, 'Copy runs the same script in a PowerShell of its own');
  assert.ok(script.startsWith(`$ErrorActionPreference = 'Stop'; Set-Location -LiteralPath '${workspace.replace(/'/g, "''")}'`));
  assert.ok(script.includes(`$env:CODEX_HOME = 'C:\\Users\\Fictional\\.codex-it''s'`));
  assert.ok(script.endsWith(`& 'C:\\Tools\\codex.exe'`));
  assert.equal(fs.readdirSync(tmp).length, 0, 'no script file on Windows');
  for (const odd of [undefined, '', 'Windows', '.\\Windows', 'C:\\Win"dows', 'C:\\Windows\\..\\Users\\x', '\\\\server\\share', 'C:\\Win%x%', 'C:\\Win&x']) {
    assert.equal(windowsSystem(odd).cmd, 'C:\\Windows\\System32\\cmd.exe', String(odd));
  }
  assert.equal(windowsSystem('C:\\Windows\\').powershell, 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
});

test('Linux: a terminal counts only when the script started; one that ends with an error is passed over', async (t) => {
  const { workspace, tmp } = await folders(t);
  const linux = (spawn: Spawner, found: string[]) => deps(tmp, recorder().open, { platform: 'linux', spawn, env: () => ({}), binary: (c) => (c === 'claude' || found.includes(c) ? `/usr/bin/${c}` : null) });

  resetTerminalCooldown();
  const first = emulators((file) => (file.endsWith('x-terminal-emulator') ? 'exit1' : 'starts'));
  const opened = await openAssistantTerminal('claude-code', workspace, linux(first.spawn, ['x-terminal-emulator', 'gnome-terminal', 'konsole']));
  assert.equal(opened.opened, true);
  assert.deepEqual(first.calls.map((c) => [c.file, c.args[0]]), [['/usr/bin/x-terminal-emulator', '-e'], ['/usr/bin/gnome-terminal', '--']],
    'started, then ended with 1 before the script ran: the next one is tried');
  assert.ok(first.calls[1].script!.startsWith('#!/bin/sh\n') && /^unset CLAUDE_CONFIG_DIR /m.test(copied(first.calls[1].script!.split('\n')[4])));

  resetTerminalCooldown();
  const none = emulators((file) => (file.endsWith('xterm') ? 'error' : file.endsWith('konsole') ? 'silent' : 'exit1'));
  const failed = await openAssistantTerminal('claude-code', workspace, linux(none.spawn, ['x-terminal-emulator', 'konsole', 'xterm']));
  assert.equal(failed.opened, false);
  assert.equal(failed.opened === false && failed.reason, 'no_terminal');
  assert.equal(none.calls.length, 3, 'every terminal tried: one ended with 1, one showed nothing in time, one could not start');
  assert.match(failed.command, /^printf '%s' '/, 'the command to copy is offered instead');

  resetTerminalCooldown();
  const missing = await openAssistantTerminal('claude-code', workspace, linux(emulators(() => 'starts').spawn, []));
  assert.equal(missing.opened === false && missing.reason, 'no_terminal');
  assert.deepEqual(fs.readdirSync(tmp), [], 'every script and mark is removed');
});

/**
 * Runs `argv` with a real pseudo-terminal as its controlling terminal and input (as in a terminal window): waits for
 * the stub assistant's start mark, types one line, and reports what was shown and the exit status. The timeouts only
 * bound a failure; nothing waits on them when it works.
 */
const PTY_RUNNER = String.raw`
import os, sys, json, time, select, subprocess, fcntl, termios
master, slave = os.openpty()
def own_terminal():
    fcntl.ioctl(0, termios.TIOCSCTTY, 0)
p = subprocess.Popen(sys.argv[1:], stdin=slave, stdout=slave, stderr=slave, start_new_session=True, preexec_fn=own_terminal, env=json.loads(os.environ['PTY_ENV']))
os.close(slave)
out = b''
def read_until(text, seconds):
    global out
    end = time.time() + seconds
    while text not in out and time.time() < end:
        r, _, _ = select.select([master], [], [], 0.1)
        if r:
            try:
                chunk = os.read(master, 4096)
            except OSError:
                break
            if not chunk:
                break
            out += chunk
read_until(b'STUB-START', 10)
os.write(master, b'exit 37\n')
read_until(b'STUB-GOT:', 10)
try:
    code = p.wait(timeout=10)
except subprocess.TimeoutExpired:
    p.kill(); code = 'killed'
print(json.dumps({'output': out.decode('utf-8', 'replace'), 'code': code}))
`;

const ptyAvailable = posix && fs.existsSync('/dev/ptmx') && spawnSync('python3', ['-c', 'import pty, termios, fcntl'], { env: { PATH: process.env['PATH'] } }).status === 0;

test('in a real terminal the assistant gets what the user types, and no hidden shell reads it (Copy and the window)', { skip: !ptyAvailable }, async (t) => {
  const { root, workspace } = await folders(t);
  const bin = path.join(root, `stub assistant it's`);
  await fsp.writeFile(bin, '#!/bin/sh\necho STUB-START\nIFS= read -r line\necho "STUB-GOT:$line"\nexit 5\n', { mode: 0o755 });
  const p = terminalPlan('claude-code', workspace, { binary: () => bin, env: () => ({}) });
  const env = { PATH: '/usr/bin:/bin' };
  const inTerminal = (argv: string[]) => {
    const run = spawnSync('python3', ['-c', PTY_RUNNER, ...argv], { env: { PATH: process.env['PATH'], PTY_ENV: JSON.stringify(env) }, encoding: 'utf-8', timeout: 60_000 });
    assert.equal(run.status, 0, run.stderr);
    return JSON.parse(run.stdout) as { output: string; code: number | string };
  };
  const check = (what: string, result: { output: string; code: number | string }) => {
    assert.match(result.output, /STUB-START/, `${what}: the assistant started`);
    assert.match(result.output, /STUB-GOT:exit 37/, `${what}: the line typed went to the assistant`);
    assert.equal(result.code, 5, `${what}: the assistant's own exit, not a shell running "exit 37"`);
  };
  // The copied line, pasted into a shell.
  check('Copy', inTerminal(['/bin/sh', '-c', posixCommand(p)]));
  // The window's file, as Terminal runs it.
  const dir = await fsp.mkdtemp(path.join(root, 'window-'));
  const file = path.join(dir, 'open-claude.command');
  await fsp.writeFile(file, posixScript(p), { mode: 0o700 });
  check('window', inTerminal(['/bin/sh', file]));
});

test('refused: an unknown assistant, one not installed, an account that cannot be used, a second click at once', async (t) => {
  resetTerminalCooldown();
  const { workspace, tmp } = await folders(t);
  assert.throws(() => terminalAssistant('bash'), status(400));
  assert.throws(() => terminalAssistant('../claude'), status(400));
  assert.equal(terminalAssistant(undefined), 'claude-code');
  const { open, calls } = recorder();
  await assert.rejects(openAssistantTerminal('claude-code', workspace, deps(tmp, open, { binary: () => null })), status(409));
  await assert.rejects(openAssistantTerminal('claude-code', workspace, deps(tmp, open, { env: () => { throw Object.assign(new Error('gone'), { statusCode: 409 }); } })), status(409));
  await assert.rejects(openAssistantTerminal('claude-code', path.join(workspace, 'missing'), deps(tmp, open)), status(409));
  assert.equal(calls.length, 0);
  let now = 5_000_000;
  await openAssistantTerminal('claude-code', workspace, deps(tmp, open, { now: () => now }));
  now += 1_000;
  await assert.rejects(openAssistantTerminal('claude-code', workspace, deps(tmp, open, { now: () => now })), status(429));
  now += 5_000;
  await openAssistantTerminal('claude-code', workspace, deps(tmp, open, { now: () => now }));
  assert.equal(calls.length, 2);
});

test('routes: the server\'s workspace with the account chosen in Settings, whatever the request names; a stale dialog is refused', { skip: process.platform !== 'darwin' && process.platform !== 'linux' }, async (t) => {
  resetTerminalCooldown();
  const { root, workspace } = await folders(t);
  const other = path.join(root, 'Fictional other workspace');
  await fsp.mkdir(other);
  // A fake claude on PATH (never run by the opener) and a chosen account folder under the fictional home.
  const bin = path.join(root, 'bin');
  await fsp.mkdir(bin);
  await fsp.writeFile(path.join(bin, 'claude'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const team = path.join(home, '.claude-team');
  await fsp.mkdir(team, { recursive: true });
  await fsp.mkdir(path.join(home, '.gtd'), { recursive: true });
  await fsp.writeFile(path.join(home, '.gtd', 'config.json'), JSON.stringify({ assistant_accounts: { 'claude-code': { folder: team, added: [] } } }));
  const previous = { path: process.env['PATH'], ws: process.env['ESB_WORKSPACE_PATH'], token: process.env['CLAUDE_CODE_OAUTH_TOKEN'] };
  process.env['PATH'] = [bin, '/usr/bin', '/bin'].join(path.delimiter);
  process.env['ESB_WORKSPACE_PATH'] = workspace;
  process.env['CLAUDE_CODE_OAUTH_TOKEN'] = 'fictional-token';
  // macOS opens the window with /usr/bin/open; Linux starts a terminal emulator, here a fictional one on PATH that
  // runs the script as a window would. Either way, the call is recorded and nothing opens.
  const mac = recorder();
  const linux = emulators(() => 'starts');
  if (process.platform === 'linux') await fsp.writeFile(path.join(bin, 'x-terminal-emulator'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const calls = process.platform === 'darwin' ? mac.calls : linux.calls;
  terminalHooks.open = mac.open;
  terminalHooks.spawn = linux.spawn;
  let listener: ReturnType<express.Express['listen']> | null = null;
  // Cleaned up in `finally`, not an after-hook: the scripts sit in the system's temporary folder.
  const cleanup = async () => {
    terminalHooks.open = undefined;
    terminalHooks.spawn = undefined;
    listener?.close();
    // The route writes its script in the system's temporary folder; the stub never ran it, so it is removed here.
    for (const call of calls) {
      const script = call.args.find((a) => a.endsWith('.command') || a.endsWith('.sh'));
      if (script) { await fsp.rm(script, { force: true }); await fsp.rmdir(path.dirname(script)).catch(() => {}); }
    }
    process.env['PATH'] = previous.path;
    if (previous.ws === undefined) delete process.env['ESB_WORKSPACE_PATH']; else process.env['ESB_WORKSPACE_PATH'] = previous.ws;
    if (previous.token === undefined) delete process.env['CLAUDE_CODE_OAUTH_TOKEN']; else process.env['CLAUDE_CODE_OAUTH_TOKEN'] = previous.token;
    await fsp.rm(path.join(home, '.gtd'), { recursive: true, force: true });
    await fsp.rm(team, { recursive: true, force: true });
    await fsp.rm(root, { recursive: true, force: true });
  };
  try {
    const { registerRoutes } = await import('../src/routes');
    const { errorHandler } = await import('../src/middleware/errorHandler');
    const app = express();
    app.use(express.json());
    registerRoutes(app);
    app.use(errorHandler);
    listener = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => listener!.once('listening', resolve));
    const base = `http://127.0.0.1:${(listener.address() as AddressInfo).port}/api/runner`;
    const pinned = (ws: string) => ({ 'X-GTD-Workspace': encodeURIComponent(ws) });
    const post = (body: unknown, headers: Record<string, string> = {}) => fetch(`${base}/open-terminal`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });

    const shown = await (await fetch(`${base}/terminal-command?assistant=claude-code`, { headers: pinned(workspace) })).json() as { command: string };
    assert.ok(copied(shown.command).includes(`export CLAUDE_CONFIG_DIR=${shellLiteral(team)}`));
    assert.ok(copied(shown.command).includes(`exec ${shellLiteral(path.join(bin, 'claude'))}`), 'the program by its full path');
    assert.equal((await fetch(`${base}/terminal-command?assistant=bash`)).status, 400);

    const res = await post({ assistant: 'claude-code', folder: '/elsewhere', path: '/elsewhere', program: 'sh', workspace: '/elsewhere' }, pinned(workspace));
    assert.equal(res.status, 200);
    const body = await res.json() as { opened: boolean; command: string };
    assert.equal(body.opened, true);
    assert.equal(body.command, shown.command);
    assert.equal(calls.length, 1);
    const script = copied(calls[0].script!.split('\n')[4]);
    assert.ok(!calls[0].script!.includes('fictional-token'));
    assert.ok(script.includes(`cd -- ${shellLiteral(workspace)} || exit 1`), 'the open workspace, not a folder from the request');
    assert.ok(script.includes(`export CLAUDE_CONFIG_DIR=${shellLiteral(team)}`), 'the account folder the dashboard uses');
    assert.ok(/^unset .*CLAUDE_CODE_OAUTH_TOKEN/m.test(script), 'a named folder clears the inherited sign-in');
    assert.ok(!script.includes('fictional-token') && !script.includes('/elsewhere'));
    assert.equal(calls[0].env['CLAUDE_CONFIG_DIR'], team);
    assert.equal(calls[0].env['CLAUDE_CODE_OAUTH_TOKEN'], undefined);
    const runner = await (await fetch(base, { headers: pinned(workspace) })).json() as { workspace?: string };
    assert.equal(runner.workspace, workspace, 'the status names the workspace its fixes are bound to');

    // A dialog opened for this workspace, clicked after another one was opened in another tab: refused, nothing opens.
    resetTerminalCooldown();
    process.env['ESB_WORKSPACE_PATH'] = other;
    const stale = await post({ assistant: 'claude-code' }, pinned(workspace));
    assert.equal(stale.status, 409);
    assert.equal((await stale.json() as { details?: { code?: string } }).details?.code, 'other_workspace');
    assert.equal((await fetch(`${base}/terminal-command?assistant=claude-code`, { headers: pinned(workspace) })).status, 409, 'its command is not shown either');
    assert.equal(calls.length, 1);
    process.env['ESB_WORKSPACE_PATH'] = workspace;

    assert.equal((await post({ assistant: 'claude-code' }, pinned(workspace))).status, 200);
    assert.equal((await post({ assistant: 'claude-code' }, pinned(workspace))).status, 429, 'a double click opens one window');
    resetTerminalCooldown();
    assert.equal((await post({ assistant: 'sh' })).status, 400);
    if (!findCommand('codex')) assert.equal((await post({ assistant: 'codex' })).status, 409, 'Codex is not installed here');
    assert.equal(calls.length, 2);
  } finally {
    await cleanup();
  }
});
