import * as zlib from 'zlib';
import { crc32 } from './zip';

/**
 * A strict, dependency-free reader for the ZIP packages Office files use (.docx, .pptx). The whole package is
 * validated once: the directory and every entry's local header, data and data descriptor inside the file, before the
 * directory and not overlapping; local and central headers agreeing; every name present exactly once. Entries are
 * then unpacked one at a time, within a byte limit, and checked against their CRC-32. Nothing is written to disk and
 * no entry name is ever used as a path.
 */

const ZIP_LOCAL = 0x04034b50;
const ZIP_CENTRAL = 0x02014b50;
const ZIP_END = 0x06054b50;
const ZIP_DESCRIPTOR = 0x08074b50;

/** The first four bytes of a ZIP package, read little-endian. */
export const ZIP_SIGNATURE = ZIP_LOCAL;

export interface ZipMember {
  name: string;
  flags: number;
  method: number;
  crc: number;
  packed: number;
  size: number;
  /** Offset of the member's data in the package. */
  data: number;
}

/** Names present more than once: the first copy is in `members`. */
export type ZipIndex = { ok: true; members: Map<string, ZipMember>; duplicates: Set<string> } | { ok: false; problem: string };

export interface ZipIndexOptions {
  /** At most this many members (a ZIP without ZIP64 holds at most 65,535). */
  maxMembers?: number;
  /** Refuse a package with any name twice; otherwise they are listed in `duplicates` for the caller to judge. */
  rejectDuplicates?: boolean;
}

/**
 * Every member of a ZIP package, by name, or a reason it cannot be read: a phrase such as "its package directory is
 * damaged". `kind` names the package in the reason for a file that is not one ("it is not a complete Word package").
 */
export function zipIndex(buffer: Buffer, kind: string, { maxMembers = 65_535, rejectDuplicates = false }: ZipIndexOptions = {}): ZipIndex {
  const fail = (problem: string): ZipIndex => ({ ok: false, problem });
  let end = -1;
  for (let i = buffer.length - 22; i >= Math.max(0, buffer.length - 22 - 65535); i--) {
    if (buffer.readUInt32LE(i) === ZIP_END && i + 22 + buffer.readUInt16LE(i + 20) === buffer.length) { end = i; break; }
  }
  if (end < 0) return fail(`it is not a complete ${kind} package`);
  if (buffer.readUInt16LE(end + 4) !== 0 || buffer.readUInt16LE(end + 6) !== 0) return fail('it is split over several files');
  const count = buffer.readUInt16LE(end + 10);
  const dirSize = buffer.readUInt32LE(end + 12);
  const dirStart = buffer.readUInt32LE(end + 16);
  if (count === 0xffff || dirStart === 0xffffffff || dirSize === 0xffffffff) return fail('it uses a ZIP64 package, which is not read here');
  if (count !== buffer.readUInt16LE(end + 8) || dirStart + dirSize !== end) return fail('its package directory is damaged');
  if (count > maxMembers) return fail(`its package holds over ${maxMembers} files`);

  let at = dirStart;
  const members = new Map<string, ZipMember>();
  const duplicates = new Set<string>();
  const ranges: [number, number][] = [];
  for (let n = 0; n < count; n++) {
    if (at + 46 > end || buffer.readUInt32LE(at) !== ZIP_CENTRAL) return fail('its package directory is damaged');
    const nameLength = buffer.readUInt16LE(at + 28);
    const next = at + 46 + nameLength + buffer.readUInt16LE(at + 30) + buffer.readUInt16LE(at + 32);
    if (next > end || buffer.readUInt16LE(at + 34) !== 0) return fail('its package directory is damaged');
    const flags = buffer.readUInt16LE(at + 8);
    // Bit 11: the name is UTF-8; otherwise it is read byte for byte.
    const encoding = flags & 0x800 ? 'utf8' : 'latin1';
    const name = buffer.toString(encoding, at + 46, at + 46 + nameLength);
    const method = buffer.readUInt16LE(at + 10);
    const crc = buffer.readUInt32LE(at + 16);
    const packed = buffer.readUInt32LE(at + 20);
    const size = buffer.readUInt32LE(at + 24);
    const local = buffer.readUInt32LE(at + 42);
    at = next;

    // The member's local header, data and data descriptor, all before the directory.
    if (local + 30 > dirStart || buffer.readUInt32LE(local) !== ZIP_LOCAL) return fail('its package is damaged');
    const localNameLength = buffer.readUInt16LE(local + 26);
    const data = local + 30 + localNameLength + buffer.readUInt16LE(local + 28);
    if (buffer.readUInt16LE(local + 6) !== flags || buffer.readUInt16LE(local + 8) !== method
      || local + 30 + localNameLength > dirStart || buffer.toString(encoding, local + 30, local + 30 + localNameLength) !== name) return fail('its package headers disagree');
    let stop = data + packed;
    if (flags & 0x8) {
      // A data descriptor follows the data, with or without its signature, and must state what the directory states.
      const states = (o: number) => o + 12 <= dirStart && buffer.readUInt32LE(o) === crc && buffer.readUInt32LE(o + 4) === packed && buffer.readUInt32LE(o + 8) === size;
      if (stop + 16 <= dirStart && buffer.readUInt32LE(stop) === ZIP_DESCRIPTOR && states(stop + 4)) stop += 16;
      else if (states(stop)) stop += 12;
      else return fail('its package headers disagree');
    } else if (buffer.readUInt32LE(local + 14) !== crc || buffer.readUInt32LE(local + 18) !== packed || buffer.readUInt32LE(local + 22) !== size) {
      return fail('its package headers disagree');
    }
    if (stop > dirStart) return fail('its package is damaged');
    ranges.push([local, stop]);
    if (members.has(name)) {
      if (rejectDuplicates) return fail(`it holds ${name} twice`);
      duplicates.add(name);
    } else members.set(name, { name, flags, method, crc, packed, size, data });
  }
  if (at !== end) return fail('its package directory is damaged');
  ranges.sort((a, b) => a[0] - b[0]);
  for (let n = 1; n < ranges.length; n++) if (ranges[n]![0] < ranges[n - 1]![1]) return fail('its package entries overlap');
  return { ok: true, members, duplicates };
}

/**
 * One member's bytes, unpacked within `max` bytes and checked against its CRC-32, or a reason it cannot be read.
 * `what` names the member in that reason, as in "its text is encrypted".
 */
export function zipRead(buffer: Buffer, member: ZipMember, max: number, what: string): Buffer | string {
  if (member.flags & 0x41) return `${what} is encrypted`;
  if (member.size > max) return `${what} is over ${Math.round(max / 1024 / 1024)} MB unpacked`;
  if (member.method !== 0 && member.method !== 8) return 'its package uses a compression that is not read here';

  const data = buffer.subarray(member.data, member.data + member.packed);
  let out: Buffer;
  if (member.method === 0) out = data;
  else {
    try {
      const inflated = zlib.inflateRawSync(data, { maxOutputLength: Math.max(1, max), info: true }) as unknown as { buffer: Buffer; engine: { bytesWritten: number } };
      if (inflated.engine.bytesWritten !== data.length) return `${what} does not fill the space the package states`;
      out = inflated.buffer;
    } catch { return `${what} could not be unpacked`; }
  }
  if (out.length !== member.size) return `${what} did not unpack to the size the package states`;
  if (crc32(out) !== member.crc) return `${what} does not match its checksum`;
  return out;
}
