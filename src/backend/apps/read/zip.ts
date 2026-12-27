/** A small reader for zip files, with zip64. */
import zlib from "node:zlib";
import { BadFile, check, MAX_READ, slice, u64, type Source } from "./source.ts";

const MAX_ENTRIES = 100_000;

export interface ZipEntry {
  name: string;
  size: number;
  packed: number;
  method: number;
  /** Where the header before the content is. */
  at: number;
}

export interface Zip {
  entries: ZipEntry[];
  find(name: string): ZipEntry | undefined;
  /** The content of an entry, at most `limit` bytes. */
  read(entry: ZipEntry, limit?: number): Buffer;
  /** An entry that is stored as it is, without a copy. */
  source(entry: ZipEntry): Source | null;
}

/** Where the list of files is, from the record at the very end. */
function findList(source: Source) {
  const length = Math.min(source.size, 65_535 + 22 + 20);
  const tail = source.read(source.size - length, length);
  let end = tail.length - 22;
  while (end >= 0 && tail.readUInt32LE(end) !== 0x06054b50) end--;
  check(end >= 0);
  let count = tail.readUInt16LE(end + 10);
  let size = tail.readUInt32LE(end + 12);
  let offset = tail.readUInt32LE(end + 16);
  // With more than fits, the real numbers are in the zip64 record before.
  if (count === 0xffff || size === 0xffffffff || offset === 0xffffffff) {
    const locator = end - 20;
    check(locator >= 0 && tail.readUInt32LE(locator) === 0x07064b50);
    const record = source.read(u64(tail, locator + 8), 56);
    check(record.readUInt32LE(0) === 0x06064b50);
    count = u64(record, 32);
    size = u64(record, 40);
    offset = u64(record, 48);
  }
  return { count, size, offset };
}

/** The sizes and place an entry has in its zip64 field. */
function zip64(extra: Buffer, entry: ZipEntry) {
  let at = 0;
  while (at + 4 <= extra.length) {
    const id = extra.readUInt16LE(at);
    const length = extra.readUInt16LE(at + 2);
    if (id === 1) {
      let next = at + 4;
      const take = () => {
        check(next + 8 <= extra.length);
        const value = u64(extra, next);
        next += 8;
        return value;
      };
      if (entry.size === 0xffffffff) entry.size = take();
      if (entry.packed === 0xffffffff) entry.packed = take();
      if (entry.at === 0xffffffff) entry.at = take();
      return;
    }
    at += 4 + length;
  }
}

export function openZip(source: Source): Zip {
  const { count, size, offset } = findList(source);
  check(count <= MAX_ENTRIES && size <= MAX_READ);
  const list = source.read(offset, size);
  const entries: ZipEntry[] = [];
  let at = 0;
  for (let i = 0; i < count; i++) {
    check(at + 46 <= list.length && list.readUInt32LE(at) === 0x02014b50);
    const nameLength = list.readUInt16LE(at + 28);
    const extraLength = list.readUInt16LE(at + 30);
    const commentLength = list.readUInt16LE(at + 32);
    const nameEnd = at + 46 + nameLength;
    check(nameEnd + extraLength <= list.length);
    const entry = {
      name: list.toString("utf8", at + 46, nameEnd),
      method: list.readUInt16LE(at + 10),
      packed: list.readUInt32LE(at + 20),
      size: list.readUInt32LE(at + 24),
      at: list.readUInt32LE(at + 42),
    };
    zip64(list.subarray(nameEnd, nameEnd + extraLength), entry);
    entries.push(entry);
    at = nameEnd + extraLength + commentLength;
  }
  const byName = new Map(entries.map((entry) => [entry.name, entry]));
  const contentAt = (entry: ZipEntry) => {
    const local = source.read(entry.at, 30);
    check(local.readUInt32LE(0) === 0x04034b50);
    return entry.at + 30 + local.readUInt16LE(26) + local.readUInt16LE(28);
  };
  return {
    entries,
    find: (name) => byName.get(name),
    read(entry, limit = MAX_READ) {
      check(entry.size <= limit && entry.packed <= MAX_READ);
      const packed = source.read(contentAt(entry), entry.packed);
      if (entry.method === 0) return packed;
      check(entry.method === 8);
      try {
        return zlib.inflateRawSync(packed, {
          maxOutputLength: Math.min(limit, MAX_READ) || 1,
        });
      } catch {
        throw new BadFile();
      }
    },
    source: (entry) =>
      entry.method === 0 ? slice(source, contentAt(entry), entry.packed) : null,
  };
}
