import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import { ClaudeCodeAdapter, launch, stopTree, type RunOutcome } from '../src/services/agentRunner';

const posix = { skip: process.platform === 'win32' };
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch (err) { return (err as NodeJS.ErrnoException).code === 'EPERM'; } };
/**
 * Whether the test's child is still there; if so it is ended at once, right after being seen alive, so a failing test
 * leaves nothing behind. Never signalled later from a stored pid, which another process may have taken by then.
 */
const leftOver = (pid: number) => {
  if (!alive(pid)) return false;
  try { process.kill(pid, 'SIGKILL'); } catch { /* gone meanwhile */ }
  return true;
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function folder(t: { after: (fn: () => Promise<void> | void) => void }): Promise<string> {
  const dir = await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), 'gtd-cleanup-')));
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));
  return dir;
}

/**
 * A script that starts a child ignoring SIGTERM, with no pipes of its own (so nothing holds the output open), writes
 * the child's pid to `pidFile`, then does `then` (exit at once, or exit on SIGTERM).
 */
function parentScript(pidFile: string, then: string): string {
  return `
const { spawn } = require('child_process');
const fs = require('fs');
const child = spawn(process.execPath, ['-e', "process.on('SIGTERM', () => {}); setTimeout(() => {}, 60000)"], { stdio: 'ignore' });
fs.writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
${then}`;
}

async function childPid(file: string): Promise<number> {
  for (let i = 0; i < 100; i++) {
    const text = await fsp.readFile(file, 'utf-8').catch(() => '');
    if (text) { await sleep(100); return Number(text); }
    await sleep(50);
  }
  throw new Error('the child never started');
}

test('Stop does not end with the parent: a child that ignores the polite request is still stopped before Stop returns', posix, async (t) => {
  const dir = await folder(t);
  const pidFile = path.join(dir, 'child.pid');
  const script = path.join(dir, 'parent.js');
  // The parent leaves at once on the polite request; its child ignores it.
  await fsp.writeFile(script, parentScript(pidFile, `process.on('SIGTERM', () => process.exit(0)); setTimeout(() => {}, 60000);`));
  const parent = launch(process.execPath, [script], dir, process.env);
  const pid = await childPid(pidFile);
  await stopTree(parent);
  assert.equal(leftOver(pid), false, 'the child is gone when Stop returns');
});

test('a run is reported ended only once everything it started is gone, also when the main process ends on its own', posix, async (t) => {
  const dir = await folder(t);
  const pidFile = path.join(dir, 'child.pid');
  const bin = path.join(dir, 'fake-claude');
  await fsp.writeFile(bin, `#!/usr/bin/env node
${parentScript(pidFile, `setTimeout(() => { process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success' }) + '\\n'); process.exit(0); }, 300);`)}
`, { mode: 0o755 });
  let pid = 0;
  const outcome = await new Promise<{ o: RunOutcome; childAlive: boolean }>((resolve) => {
    new ClaudeCodeAdapter(() => bin).start(dir, '/gtd-context-analyze CU-2026-0001', (o) => resolve({ o, childAlive: pid ? alive(pid) : true }));
    void childPid(pidFile).then((p) => { pid = p; });
  });
  assert.equal(outcome.o.exit_code, 0);
  assert.equal(outcome.childAlive && leftOver(pid), false, 'nothing the run started is left when it is reported ended');
});
