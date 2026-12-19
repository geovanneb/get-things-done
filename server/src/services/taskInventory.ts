import { constants, promises as fs } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { topLevelName, workspaceEntry } from '../utils/files';
import type { PublishInput } from './taskPublishPlan';

export type Inventory = PublishInput['baseline'];
export type Entry = Inventory['entries'][number];
export const hashBytes = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const limit = 64 * 1024 * 1024;
const refused = () => new Error('Task inventory unavailable.');

export function inventoryDigest(entries: readonly Entry[]) {
  const records = entries.map(e => JSON.stringify([e.path, e.kind, e.bytes && hashBytes(e.bytes)]));
  return hashBytes(Buffer.from(records.sort().join('\n')));
}

/** Bounded, complete file read. Symlinks, hard links, devices and torn reads refuse the snapshot. */
export async function readOwnedFile(ws: string, target: string, max: number) {
  const file = await workspaceEntry(ws, target);
  const before = await fs.lstat(file);
  if (!before.isFile() || before.nlink !== 1 || before.size > max) throw refused();
  const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.size !== before.size
      || stat.dev !== before.dev || stat.ino !== before.ino) throw refused();
    const bytes = Buffer.alloc(stat.size);
    let n = 0;
    while (n < bytes.length) {
      const { bytesRead } = await handle.read(bytes, n, bytes.length - n, n);
      if (!bytesRead) throw refused();
      n += bytesRead;
    }
    const end = await handle.stat();
    if (end.ctimeMs !== stat.ctimeMs || end.size !== stat.size || end.nlink !== 1) throw refused();
    return bytes;
  } finally { await handle.close(); }
}

export async function taskInventory(ws: string, id: string): Promise<Inventory> {
  const root = path.join(ws, 'tasks', 'active', topLevelName(id));
  const entries: Entry[] = [];
  let remaining = limit;
  async function visit(dir: string, prefix: string, depth: number) {
    if (depth > 20) throw refused();
    const folder = await workspaceEntry(ws, dir);
    const before = await fs.lstat(folder);
    if (!before.isDirectory()) throw refused();
    const children = await fs.opendir(folder);
    for await (const child of children) {
      const name = child.name.toString();
      if (entries.length >= 2000 || name.includes('\uFFFD')) throw refused();
      const relative = prefix + topLevelName(name);
      const file = path.join(folder, name);
      if (child.isDirectory()) {
        entries.push({ path: relative, kind: 'directory' });
        await visit(file, relative + '/', depth + 1);
      } else {
        if (!child.isFile()) throw refused();
        const bytes = await readOwnedFile(ws, file, remaining);
        remaining -= bytes.length;
        entries.push({ path: relative, kind: 'file', bytes });
      }
    }
    const end = await fs.lstat(folder);
    if (end.ino !== before.ino || end.dev !== before.dev || end.ctimeMs !== before.ctimeMs) throw refused();
  }
  await visit(root, '', 0);
  const task = entries.find(e => e.path === 'task.md')?.bytes;
  if (!task) throw refused();
  return { revision: hashBytes(task).slice(0, 32), entries };
}
