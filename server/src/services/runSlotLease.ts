import * as fsp from 'fs/promises';
import * as path from 'path';
import { randomBytes } from 'crypto';
import { lock, unlock } from '../utils/fileLock';
import { workspaceEntry, writeWorkspaceFile } from '../utils/files';
import { processAlive } from './runState';

/**
 * The workspace's one-run lease (#585 part 5): whichever dashboard runs something in a workspace (an analysis, an
 * apply or a task's background run) holds it, so no other dashboard on this computer starts a run there meanwhile.
 *
 * Checked and taken in one step under a file lock shared by every dashboard (`acquire`), kept fresh while the run or
 * its clean-up goes, and given back only by its holder once everything the run started is gone. A lease whose holder
 * stopped (a crash, a shutdown before the clean-up was confirmed) still blocks while it is fresh, or its process or
 * process group is still there: those are probed (signal 0), never signalled. It is never taken over by age alone
 * while any of that holds; only a lease with none of it left is treated as free.
 *
 * `.situation-board/run-slot.json`: { holder, lease_id, heartbeat_at, pid } and nothing else.
 */

export interface Lease { holder: string; lease_id: string; heartbeat_at: string; pid: number | null }

const FILE = ['.situation-board', 'run-slot.json'];
const LOCK = ['.situation-board', 'run-slot.lock'];
const HEARTBEAT_MS = 10_000;
const FRESH_MS = 35_000;
const LOCK_WAIT_MS = 5_000;
const LEASE_ID = /^[0-9a-f]{32}$/;
const HOLDER = /^(CU|TASK)-\d{4}-\d{4}$/;

/** The leases this dashboard holds, by workspace, with their heartbeat. */
const mine = new Map<string, { lease: Lease; timer: NodeJS.Timeout }>();
/** Leases this dashboard gave back (their file may still be on its way out): never a reason to refuse. */
const given = new Set<string>();

function groupAlive(pid: number | null): boolean {
  if (pid === null || pid <= 1 || process.platform === 'win32') return false;
  try { process.kill(-pid, 0); return true; } catch (err) { return (err as NodeJS.ErrnoException).code === 'EPERM'; }
}

/** Whether a lease may still be in use: fresh, or its process or process group still there. */
export function leaseLive(lease: Lease, now = Date.now()): boolean {
  return now - Date.parse(lease.heartbeat_at) < FRESH_MS || processAlive(lease.pid) || groupAlive(lease.pid);
}

/** The lease on disk: none, one, or one that cannot be read (which blocks, never reads as free). */
async function readLease(ws: string): Promise<{ state: 'none' } | { state: 'ok'; lease: Lease } | { state: 'unreadable' }> {
  let file: string;
  try { file = await workspaceEntry(ws, path.join(ws, ...FILE), true); } catch { return { state: 'unreadable' }; }
  let text: string;
  try {
    const st = await fsp.lstat(file);
    if (!st.isFile()) return { state: 'unreadable' };
    text = await fsp.readFile(file, 'utf-8');
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT' ? { state: 'none' } : { state: 'unreadable' };
  }
  try {
    const v = JSON.parse(text) as Record<string, unknown>;
    const pid = v['pid'] === null ? null : Number.isInteger(v['pid']) && (v['pid'] as number) > 0 ? v['pid'] as number : undefined;
    if (typeof v['holder'] !== 'string' || !HOLDER.test(v['holder']) || typeof v['lease_id'] !== 'string' || !LEASE_ID.test(v['lease_id'])
      || typeof v['heartbeat_at'] !== 'string' || Number.isNaN(Date.parse(v['heartbeat_at'])) || pid === undefined) return { state: 'unreadable' };
    return { state: 'ok', lease: { holder: v['holder'], lease_id: v['lease_id'], heartbeat_at: v['heartbeat_at'], pid } };
  } catch {
    return { state: 'unreadable' };
  }
}

async function writeLease(ws: string, lease: Lease): Promise<void> {
  await writeWorkspaceFile(ws, path.join(ws, ...FILE), `${JSON.stringify(lease, null, 2)}\n`);
}

async function underLock<T>(ws: string, fn: () => Promise<T>): Promise<T> {
  const dir = await workspaceEntry(ws, path.join(ws, '.situation-board'), true);
  await fsp.mkdir(dir, { recursive: true });
  const file = await workspaceEntry(ws, path.join(ws, ...LOCK), true);
  const held = await lock(file, LOCK_WAIT_MS, () => Object.assign(new Error('Another dashboard is starting a run. Try again in a moment.'), { statusCode: 409, details: { code: 'busy' } }));
  try { return await fn(); } finally { await unlock(held); }
}

/** What holds the workspace's lease elsewhere, when another dashboard (or a stopped one) may still be running there. */
export type LeaseRefusal = { holder: string | null; unreadable?: true };

/**
 * Takes the workspace's lease for `holder`, after checking under the shared lock that nobody else's is live: the
 * check and the claim are one step across dashboards. Returns the refusal when it is not free. `check` runs under the
 * lock first (other evidence of a run going elsewhere); a non-null answer refuses too.
 */
export async function acquireLease(ws: string, holder: string, check?: () => Promise<string | null>): Promise<LeaseRefusal | null> {
  if (mine.has(ws)) return { holder: mine.get(ws)!.lease.holder };
  return underLock(ws, async () => {
    const now = await readLease(ws);
    if (now.state === 'unreadable') return { holder: null, unreadable: true };
    if (now.state === 'ok' && leaseLive(now.lease) && !given.has(now.lease.lease_id)) return { holder: now.lease.holder };
    const other = await check?.();
    if (other) return { holder: other };
    const lease: Lease = { holder, lease_id: randomBytes(16).toString('hex'), heartbeat_at: new Date().toISOString(), pid: null };
    await writeLease(ws, lease);
    const timer = setInterval(() => { void beat(ws); }, HEARTBEAT_MS);
    timer.unref?.();
    mine.set(ws, { lease, timer });
    return null;
  });
}

async function beat(ws: string): Promise<void> {
  const held = mine.get(ws);
  if (!held) return;
  held.lease = { ...held.lease, heartbeat_at: new Date().toISOString() };
  await underLock(ws, async () => {
    const now = await readLease(ws);
    // Only our own lease is refreshed; one another dashboard rewrote (after ours went stale) is left as it is.
    if (now.state === 'ok' && now.lease.lease_id === held.lease.lease_id) await writeLease(ws, held.lease);
  }).catch(() => {});
}

/**
 * Launches under the lease: under the shared lock, the lease must still be this dashboard's (one paused for long can
 * have had it taken over, rightly, by another dashboard), then `launch` runs (synchronously, so nothing changes in
 * between) and the run's process is written into the lease before the lock is let go. A displaced launch is refused
 * (409 `lease_lost`) before `launch` is called.
 */
export async function launchUnderLease<T>(ws: string, launch: () => T, pidOf: (launched: T) => number | null): Promise<T> {
  const held = mine.get(ws);
  if (!held) throw Object.assign(new Error('This dashboard no longer holds the run lease. Start it again.'), { statusCode: 409, details: { code: 'lease_lost' } });
  return underLock(ws, async () => {
    const now = await readLease(ws);
    if (now.state !== 'ok' || now.lease.lease_id !== held.lease.lease_id) {
      throw Object.assign(new Error('Another dashboard started a run here meanwhile. Wait for it to end, then start again.'), { statusCode: 409, details: { code: 'lease_lost' } });
    }
    const launched = launch();
    held.lease = { ...held.lease, pid: pidOf(launched), heartbeat_at: new Date().toISOString() };
    await writeLease(ws, held.lease);
    return launched;
  });
}

/**
 * Gives the lease back: only when everything the run started is gone. With `keep`, the dashboard is stopping before
 * that was confirmed: the heartbeat stops but the lease stays on disk, so its process group keeps it live for others.
 */
export async function releaseLease(ws: string, keep = false): Promise<void> {
  const held = mine.get(ws);
  if (!held) return;
  clearInterval(held.timer);
  mine.delete(ws);
  if (keep) return;
  given.add(held.lease.lease_id);
  await underLock(ws, async () => {
    const now = await readLease(ws);
    if (now.state === 'ok' && now.lease.lease_id === held.lease.lease_id) {
      const file = await workspaceEntry(ws, path.join(ws, ...FILE), true);
      await fsp.unlink(file).catch(() => {});
    }
  }).catch((err) => { console.error(`Could not give back the run lease: ${(err as Error).message}`); });
}

/** For tests: whether this dashboard holds the workspace's lease. */
export function holdsLease(ws: string): boolean {
  return mine.has(ws);
}
