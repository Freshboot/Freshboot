/** Unpacking compressed parts, and the archives inside them. */
import { Readable } from "node:stream";
import type { ReadableStream } from "node:stream/web";
import zlib from "node:zlib";
import xz from "xz-decompress";
import { BadFile, check, type Source } from "./source.ts";

/** The most that is unpacked from one file. */
const MAX_UNPACKED = 2 * 1024 ** 3;
const MAX_ENTRIES = 200_000;
const PIECE = 1024 * 1024;

function* pieces(source: Source) {
  for (let at = 0; at < source.size; at += PIECE) {
    // A copy, a view into the source must not be handed on.
    yield Buffer.from(source.read(at, Math.min(PIECE, source.size - at)));
  }
}

export type Packing = "gzip" | "xz" | "zstd" | "none";

/** How something is packed, told by its first bytes. */
export function packingOf(start: Buffer): Packing | null {
  if (start.length >= 2 && start.readUInt16BE(0) === 0x1f8b) return "gzip";
  if (start.length >= 6 && start.toString("hex", 0, 6) === "fd377a585a00") {
    return "xz";
  }
  if (start.length >= 4 && start.readUInt32LE(0) === 0xfd2fb528) return "zstd";
  return null;
}

/** The bytes of a source, unpacked. Damaged data ends in BadFile. */
export async function* unpack(
  source: Source,
  packing: Packing,
): AsyncGenerator<Buffer> {
  try {
    yield* unpacker(source, packing);
  } catch {
    // Every unpacker has errors of its own.
    throw new BadFile();
  }
}

function unpacker(source: Source, packing: Packing): AsyncIterable<Buffer> {
  const packed = Readable.from(pieces(source), { objectMode: false });
  if (packing === "none") return packed;
  if (packing === "xz") {
    const web = Readable.toWeb(packed);
    return Readable.fromWeb(
      new xz.XzReadableStream(web as never) as unknown as ReadableStream,
    );
  }
  const zipped =
    packing === "gzip" ? zlib.createGunzip() : zlib.createZstdDecompress();
  packed.on("error", (error) => zipped.destroy(error));
  return packed.pipe(zipped);
}

/** Takes exact numbers of bytes from a stream. */
export class Bytes {
  private readonly from: AsyncIterator<Buffer>;
  private rest: Buffer = Buffer.alloc(0);
  private total = 0;

  constructor(stream: AsyncIterable<Buffer>) {
    this.from = stream[Symbol.asyncIterator]();
  }

  private async more(): Promise<boolean> {
    const next = await this.from.next();
    if (next.done) return false;
    this.total += next.value.length;
    check(this.total <= MAX_UNPACKED);
    this.rest = Buffer.from(next.value);
    return true;
  }

  /** Null at a clean end. */
  async take(length: number): Promise<Buffer | null> {
    check(length >= 0 && length <= 16 * 1024 * 1024);
    const parts: Buffer[] = [];
    let left = length;
    while (left > 0) {
      if (this.rest.length === 0 && !(await this.more())) {
        if (left === length) return null;
        throw new BadFile();
      }
      const part = this.rest.subarray(0, left);
      this.rest = this.rest.subarray(part.length);
      parts.push(part);
      left -= part.length;
    }
    return Buffer.concat(parts);
  }

  async must(length: number): Promise<Buffer> {
    const data = await this.take(length);
    check(data !== null);
    return data;
  }

  async skip(length: number): Promise<void> {
    let left = length;
    while (left > 0) {
      if (this.rest.length === 0 && !(await this.more())) throw new BadFile();
      const step = Math.min(left, this.rest.length);
      this.rest = this.rest.subarray(step);
      left -= step;
    }
  }

  /** Stops the unpacking. */
  async stop(): Promise<void> {
    await this.from.return?.();
  }
}

export interface Entry {
  name: string;
  size: number;
  /** Reads the start of the content, at most this much. */
  read(limit: number): Promise<Buffer>;
}

export type Visit = (entry: Entry) => Promise<void>;

async function visit(
  bytes: Bytes,
  name: string,
  size: number,
  padded: number,
  see: Visit,
) {
  let used = 0;
  await see({
    name: name.replace(/^\.?\//, ""),
    size,
    async read(limit) {
      check(used === 0);
      const length = Math.min(size, limit);
      used = length;
      return bytes.must(length);
    },
  });
  await bytes.skip(padded - used);
}

const text = (data: Buffer) => {
  const end = data.indexOf(0);
  return data.toString("utf8", 0, end < 0 ? data.length : end);
};

function number(field: Buffer): number {
  // GNU writes large sizes in binary.
  if (field.readUInt8(0) & 0x80) {
    let value = 0;
    for (const byte of field.subarray(1)) value = value * 256 + byte;
    check(Number.isSafeInteger(value));
    return value;
  }
  const value = parseInt(text(field).trim() || "0", 8);
  check(Number.isSafeInteger(value) && value >= 0);
  return value;
}

/** Calls `see` for every file of a tar stream. */
export async function readTar(bytes: Bytes, see: Visit): Promise<void> {
  let longName: string | null = null;
  for (let count = 0; count < MAX_ENTRIES; count++) {
    const header = await bytes.take(512);
    if (!header || header.every((byte) => byte === 0)) return;
    let sum = 0;
    for (const [i, byte] of header.entries()) {
      sum += i >= 148 && i < 156 ? 32 : byte;
    }
    check(sum === number(header.subarray(148, 156)));
    const size = number(header.subarray(124, 136));
    const padded = Math.ceil(size / 512) * 512;
    const type = String.fromCharCode(header.readUInt8(156) || 48);
    if (type === "L" || type === "x") {
      check(size <= 64 * 1024);
      const data = (await bytes.must(padded)).subarray(0, size);
      if (type === "L") longName = text(data);
      else longName = /\d+ path=([^\n]*)\n/.exec(data.toString())?.[1] ?? null;
      continue;
    }
    const prefix =
      header.toString("latin1", 257, 262) === "ustar"
        ? text(header.subarray(345, 500))
        : "";
    const short = text(header.subarray(0, 100));
    const name = longName ?? (prefix ? `${prefix}/${short}` : short);
    longName = null;
    if (type === "0" || type === "7") {
      await visit(bytes, name, size, padded, see);
    } else {
      await bytes.skip(padded);
    }
  }
}

/** The "newc" cpio format that rpm uses. */
export async function readCpio(bytes: Bytes, see: Visit): Promise<void> {
  for (let count = 0; count < MAX_ENTRIES; count++) {
    const header = await bytes.take(110);
    if (!header) return;
    check(/^07070[12]$/.test(header.toString("latin1", 0, 6)));
    const field = (i: number) => {
      const at = 6 + i * 8;
      const value = parseInt(header.toString("latin1", at, at + 8), 16);
      check(Number.isInteger(value) && value >= 0);
      return value;
    };
    const mode = field(1);
    const size = field(6);
    const nameLength = field(11);
    check(nameLength > 0 && nameLength <= 4096);
    const nameAll = Math.ceil((110 + nameLength) / 4) * 4 - 110;
    const name = text(await bytes.must(nameAll));
    if (name === "TRAILER!!!") return;
    const padded = Math.ceil(size / 4) * 4;
    if ((mode & 0o170000) === 0o100000) {
      await visit(bytes, name, size, padded, see);
    } else {
      await bytes.skip(padded);
    }
  }
}
