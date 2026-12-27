import { crc32 } from "node:zlib";

export interface ZipEntry {
  /** With / between folders. */
  name: string;
  /**
   * The content. It is read twice, once to measure it, so both times have to
   * give the same.
   */
  content(): Iterable<Buffer> | AsyncIterable<Buffer>;
}

const LIMIT = 0xffff_ffff;
const STORED = 0;
const UTF8 = 0x0800;

interface Kept {
  name: Buffer;
  crc: number;
  size: number;
  offset: number;
}

/** Numbers in little endian, each as [bytes, value]. */
function pack(...fields: [2 | 4 | 8, number][]): Buffer {
  const out = Buffer.alloc(fields.reduce((all, [bytes]) => all + bytes, 0));
  let at = 0;
  for (const [bytes, value] of fields) {
    if (bytes === 8) out.writeBigUInt64LE(BigInt(value), at);
    else out.writeUIntLE(value, at, bytes);
    at += bytes;
  }
  return out;
}

function dosTime(now: Date): [number, number] {
  const time =
    (now.getUTCHours() << 11) |
    (now.getUTCMinutes() << 5) |
    (now.getUTCSeconds() >> 1);
  const date =
    ((now.getUTCFullYear() - 1980) << 9) |
    ((now.getUTCMonth() + 1) << 5) |
    now.getUTCDate();
  return [time, date];
}

/**
 * A zip file, piece by piece. Nothing is compressed: pictures and video are
 * already, and so the server stays fast. Large files use zip64.
 */
export async function* zip(entries: ZipEntry[]): AsyncGenerator<Buffer> {
  const [time, date] = dosTime(new Date());
  const kept: Kept[] = [];
  let offset = 0;
  const count = (part: Buffer) => {
    offset += part.length;
    return part;
  };

  for (const entry of entries) {
    let crc = 0;
    let size = 0;
    for await (const part of entry.content()) {
      crc = crc32(part, crc);
      size += part.length;
    }
    const name = Buffer.from(entry.name);
    kept.push({ name, crc, size, offset });
    const large = size >= LIMIT;
    const extra = large
      ? pack([2, 1], [2, 16], [8, size], [8, size])
      : Buffer.alloc(0);
    yield count(
      Buffer.concat([
        pack(
          [4, 0x04034b50],
          [2, large ? 45 : 20],
          [2, UTF8],
          [2, STORED],
          [2, time],
          [2, date],
          [4, crc],
          [4, large ? LIMIT : size],
          [4, large ? LIMIT : size],
          [2, name.length],
          [2, extra.length],
        ),
        name,
        extra,
      ]),
    );
    let sent = 0;
    for await (const part of entry.content()) {
      sent += part.length;
      yield count(part);
    }
    if (sent !== size) throw new Error(`${entry.name} changed while packed`);
  }

  const start = offset;
  for (const { name, crc, size, offset: at } of kept) {
    const large: [8, number][] = [];
    if (size >= LIMIT) large.push([8, size], [8, size]);
    if (at >= LIMIT) large.push([8, at]);
    const extra = large.length
      ? pack([2, 1], [2, large.length * 8], ...large)
      : Buffer.alloc(0);
    yield count(
      Buffer.concat([
        pack(
          [4, 0x02014b50],
          [2, 45],
          [2, large.length ? 45 : 20],
          [2, UTF8],
          [2, STORED],
          [2, time],
          [2, date],
          [4, crc],
          [4, Math.min(size, LIMIT)],
          [4, Math.min(size, LIMIT)],
          [2, name.length],
          [2, extra.length],
          [2, 0],
          [2, 0],
          [2, 0],
          [4, 0],
          [4, Math.min(at, LIMIT)],
        ),
        name,
        extra,
      ]),
    );
  }

  const length = offset - start;
  const many = kept.length >= 0xffff;
  if (many || start >= LIMIT || length >= LIMIT) {
    const end = offset;
    yield pack(
      [4, 0x06064b50],
      [8, 44],
      [2, 45],
      [2, 45],
      [4, 0],
      [4, 0],
      [8, kept.length],
      [8, kept.length],
      [8, length],
      [8, start],
    );
    yield pack([4, 0x07064b50], [4, 0], [8, end], [4, 1]);
  }
  yield pack(
    [4, 0x06054b50],
    [2, 0],
    [2, 0],
    [2, Math.min(kept.length, 0xffff)],
    [2, Math.min(kept.length, 0xffff)],
    [4, Math.min(length, LIMIT)],
    [4, Math.min(start, LIMIT)],
    [2, 0],
  );
}
