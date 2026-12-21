import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import { taskRunPath } from '../src/services/taskRunRecord';
import { ownerRecordPath } from '../src/services/taskOwner';

/**
 * The state one computer keeps while it runs tasks in the background (records with process ids and heartbeats, the
 * dashboard's waiting line, publication journals) never goes into a workspace's git history: committed, it would show
 * as a change on every heartbeat and travel to another computer, where its process ids mean nothing.
 */
test('the workspace .gitignore keeps the background run state of this computer out of git', async (t) => {
  const ws = await fsp.mkdtemp(path.join(os.tmpdir(), 'gtd-gitignore-'));
  t.after(() => fsp.rm(ws, { recursive: true, force: true }));
  await fsp.copyFile(path.join(__dirname, '..', '..', 'templates', 'workspace', 'gitignore'), path.join(ws, '.gitignore'));
  execFileSync('git', ['init', '-q'], { cwd: ws });

  const local = [
    taskRunPath('TASK-2026-0001'),
    ownerRecordPath('TASK-2026-0001'),
    '.situation-board/run-slot.json',
    '.situation-board/run-slot.lock',
    '.situation-board/task-queue.json',
    '.situation-board/publications/TASK-2026-0001',
    '.situation-board/publications/history-TASK-2026-0001-0123/task.md',
  ];
  const ignored = (file: string) => {
    try {
      execFileSync('git', ['check-ignore', '-q', '--no-index', file], { cwd: ws });
      return true;
    } catch {
      return false;
    }
  };
  assert.deepEqual(local.filter((f) => !ignored(f)), [], 'every path here is ignored');
  // The workspace's own content still is not.
  assert.equal(ignored('tasks/active/TASK-2026-0001/task.md'), false);
  assert.equal(ignored('.situation-board/reserved-ids.json'), false);
});
