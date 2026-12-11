import * as path from 'path';
import { promises as fsp } from 'fs';
import { hashFile } from '../utils/fileHash';
import { workspaceEntry } from '../utils/files';

/**
 * Removing one file the app owns as a recording kept for voices (voiceRecordings.ts): only a plain file with exactly
 * the recorded bytes, in a folder of the workspace reached without a link. Run under the owner's lock.
 *
 * - `gone`: it is not there (confirmed: the folder or file does not exist), nothing to do;
 * - `removed`: it was the recorded recording, and is removed;
 * - `changed`: something else has that name now (replaced by the user): it stays, and the caller reports it;
 * - `failed`: it could not be told (an error reading it, a link on the way): nothing is removed, try again later.
 */
export type RemoveOutcome = 'gone' | 'removed' | 'changed' | 'failed';

export async function removeOwned(ws: string, dir: string, name: string, sha256: string): Promise<RemoveOutcome> {
  if (!name || path.basename(name) !== name || name.startsWith('.')) return 'changed';
  let folder: string;
  try {
    folder = await workspaceEntry(ws, dir);
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT' ? 'gone' : 'failed';
  }
  const file = path.join(folder, name);
  let st;
  try {
    st = await fsp.lstat(file);
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT' ? 'gone' : 'failed';
  }
  if (!st.isFile()) return 'changed';
  const hash = await hashFile(file).catch(() => null);
  if (!hash) return 'failed';
  if (hash.sha256 !== sha256) return 'changed';
  try {
    await fsp.rm(file);
    return 'removed';
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT' ? 'gone' : 'failed';
  }
}
