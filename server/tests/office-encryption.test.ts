import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import { checkOfficeFile } from '../src/utils/officeEncryption';
import { listFolderFiles, saveAttachment } from '../src/utils/files';
import { compoundFile } from './helpers/compoundFile';

const ENCRYPTED = compoundFile(['\u0006DataSpaces', 'EncryptionInfo', 'EncryptedPackage']);
const ZIP = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.alloc(100)]);

async function tempDir(t: { after: (fn: () => Promise<void>) => void }): Promise<string> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'gtd-office-'));
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));
  return dir;
}

test('an encrypted Office package is detected by its encryption streams', async (t) => {
  const dir = await tempDir(t);
  const cases: Array<[string, Buffer, string | null]> = [
    ['labelled.docx', ENCRYPTED, 'encrypted'],
    ['labelled.XLSX', ENCRYPTED, 'encrypted'],
    ['normal.pptx', ZIP, null],
    // A compound file without the encryption streams: a legacy document renamed, or something else.
    ['renamed.docx', compoundFile(['WordDocument', '\u0001CompObj']), 'unsupported_container'],
    ['only-info.docx', compoundFile(['EncryptionInfo']), 'unsupported_container'],
    ['text.docx', Buffer.from('not an office file'), 'unsupported_container'],
    ['empty.xlsx', Buffer.alloc(0), 'unsupported_container'],
    ['truncated.docx', ENCRYPTED.subarray(0, 600), 'unsupported_container'],
    ['looping.docx', compoundFile(['Something'], 3, true), 'unsupported_container'],
    // Not checked: legacy formats mark encryption inside their own streams, and other types are not Office packages.
    ['legacy.doc', ENCRYPTED, null],
    ['notes.txt', ENCRYPTED, null],
  ];
  for (const [name, data, expected] of cases) {
    await fsp.writeFile(path.join(dir, name), data);
    assert.equal(await checkOfficeFile(path.join(dir, name)), expected, name);
  }
  assert.equal(await checkOfficeFile(path.join(dir, 'missing.docx')), null);
});

test('a replaced file is checked again', async (t) => {
  const dir = await tempDir(t);
  const file = path.join(dir, 'report.docx');
  await fsp.writeFile(file, ZIP);
  assert.equal(await checkOfficeFile(file), null);
  // Replaced the way an agent or a sync client would: a new file renamed over the old one.
  await fsp.writeFile(path.join(dir, 'tmp'), ENCRYPTED);
  await fsp.rename(path.join(dir, 'tmp'), file);
  assert.equal(await checkOfficeFile(file), 'encrypted');
  await fsp.writeFile(file, ZIP);
  assert.equal(await checkOfficeFile(file), null);
});

test('uploads and file lists report unreadable Office files', async (t) => {
  const dir = await tempDir(t);
  const saved = await saveAttachment(dir, 'Board deck.pptx', ENCRYPTED, 'note.md');
  assert.equal(saved.officeCheck, 'encrypted');
  const plain = await saveAttachment(dir, 'plain.docx', ZIP, 'note.md');
  assert.equal('officeCheck' in plain, false);
  // Files an agent writes straight into a subfolder are checked too.
  await fsp.mkdir(path.join(dir, 'deliverables'));
  await fsp.writeFile(path.join(dir, 'deliverables', 'draft.xlsx'), 'oops');
  const checks = Object.fromEntries((await listFolderFiles(dir)).map((f) => [f.name, f.officeCheck]));
  assert.deepEqual(checks, { 'Board_deck.pptx': 'encrypted', 'plain.docx': undefined, 'deliverables/draft.xlsx': 'unsupported_container' });
});
