/** A minimal compound file builder for tests of Office encryption checks. */
const SECTOR = 512;
const END_OF_CHAIN = 0xfffffffe;
const FREE = 0xffffffff;

function dirEntry(name: string, type: number): Buffer {
  const entry = Buffer.alloc(128);
  entry.write(name, 0, 'utf16le');
  entry.writeUInt16LE((name.length + 1) * 2, 0x40);
  entry[0x42] = type;
  entry.writeUInt32LE(FREE, 0x44); // left sibling
  entry.writeUInt32LE(FREE, 0x48); // right sibling
  entry.writeUInt32LE(FREE, 0x4c); // child
  entry.writeUInt32LE(END_OF_CHAIN, 0x74); // start sector
  return entry;
}

/**
 * A minimal compound file ([MS-CFB], 512-byte sectors): sector 0 is the FAT, the directory runs over sectors
 * 1..n so the reader must follow the FAT chain. `streams` go in the last directory sector.
 */
export function compoundFile(streams: string[], directorySectors = 2, loop = false): Buffer {
  const header = Buffer.alloc(SECTOR);
  Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]).copy(header, 0);
  header.writeUInt16LE(0x3e, 0x18);
  header.writeUInt16LE(3, 0x1a);
  header.writeUInt16LE(0xfffe, 0x1c);
  header.writeUInt16LE(9, 0x1e);
  header.writeUInt16LE(6, 0x20);
  header.writeUInt32LE(1, 0x2c); // one FAT sector
  header.writeUInt32LE(1, 0x30); // directory starts at sector 1
  header.writeUInt32LE(4096, 0x38);
  header.writeUInt32LE(END_OF_CHAIN, 0x3c);
  header.writeUInt32LE(END_OF_CHAIN, 0x44);
  for (let i = 0; i < 109; i++) header.writeUInt32LE(i === 0 ? 0 : FREE, 0x4c + i * 4);

  const fat = Buffer.alloc(SECTOR, 0xff);
  fat.writeUInt32LE(0xfffffffd, 0); // sector 0 is the FAT itself
  for (let s = 1; s <= directorySectors; s++) {
    fat.writeUInt32LE(s === directorySectors ? (loop ? 1 : END_OF_CHAIN) : s + 1, s * 4);
  }

  const directory: Buffer[] = [];
  for (let s = 1; s <= directorySectors; s++) {
    const sector = Buffer.alloc(SECTOR);
    const entries = s === 1 ? [dirEntry('Root Entry', 5)] : [];
    if (s === directorySectors) entries.push(...streams.map((n) => dirEntry(n, 2)));
    entries.forEach((e, i) => e.copy(sector, i * 128));
    directory.push(sector);
  }
  return Buffer.concat([header, fat, ...directory]);
}
