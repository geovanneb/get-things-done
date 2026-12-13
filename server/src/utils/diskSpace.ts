import { promises as fsp } from 'fs';

/** Free and total bytes of the disk holding a folder, as this process may use them. */
export interface DiskSpace { free: number; total: number }

/** Reads the disk's space; null when it cannot be read. Passed in where it matters, so tests never depend on the host disk. */
export type DiskReader = (dir: string) => Promise<DiskSpace | null>;

export const readDiskSpace: DiskReader = async (dir) => {
  const s = await fsp.statfs(dir).catch(() => null);
  return s ? { free: s.bavail * s.bsize, total: s.blocks * s.bsize } : null;
};

const GB = 1024 ** 3;

/**
 * Space always left free after an optional copy: at least 2 GB, and 5% of the disk up to 10 GB, so recording and
 * transcribing still have room.
 */
export function spareBytes(total: number): number {
  return Math.max(2 * GB, Math.min(0.05 * total, 10 * GB));
}

/**
 * Whether an optional copy of `bytes` fits: it leaves the spare space free and takes at most a quarter of what is free
 * now. A disk that cannot be read has no room.
 */
export function copyFits(disk: DiskSpace | null, bytes: number): boolean {
  if (!disk || !Number.isFinite(disk.free) || !Number.isFinite(disk.total)) return false;
  return bytes <= disk.free / 4 && disk.free - bytes >= spareBytes(disk.total);
}
