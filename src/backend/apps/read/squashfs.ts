/**
 * A small reader for squashfs, the file system inside a snap and an AppImage.
 * It only finds files by their path and reads them.
 */
import zlib from "node:zlib";
import {
  BadFile,
  bufferSource,
  check,
  clean,
  u64,
  type Source,
} from "./source.ts";
import { packingOf, unpack } from "./stream.ts";

const META = 8192;
const MAX_FILE = 2 * 1024 * 1024;

interface Inode {
  kind: "dir" | "file" | "link" | "other";
  /** For a folder: where its list starts, and how long it is. */
  block: number;
  offset: number;
  size: number;
  /** For a file. */
  start: number;
  fragment: number;
  fragmentOffset: number;
  blocks: number[];
  target: string;
}

export interface Squashfs {
  /** The content of a file, following links. Null when there is none. */
  read(path: string): Promise<Buffer | null>;
  /** The names in a folder. */
  list(path: string): Promise<string[]>;
}

/** Unpacks one block. gzip in squashfs has the zlib header, not the gzip one. */
async function unpackBlock(data: Buffer, limit: number): Promise<Buffer> {
  const packing = packingOf(data);
  if (!packing) {
    try {
      return zlib.inflateSync(data, { maxOutputLength: limit });
    } catch {
      throw new BadFile();
    }
  }
  const parts: Buffer[] = [];
  let total = 0;
  for await (const part of unpack(bufferSource(data), packing)) {
    total += part.length;
    check(total <= limit);
    parts.push(Buffer.from(part));
  }
  return Buffer.concat(parts);
}

export async function openSquashfs(source: Source): Promise<Squashfs> {
  const head = source.read(0, 96);
  check(head.readUInt32LE(0) === 0x73717368);
  const blockSize = head.readUInt32LE(12);
  const fragments = head.readUInt32LE(16);
  check(
    blockSize >= 4096 && blockSize <= 1024 * 1024 && fragments <= 1_000_000,
  );
  const root = head.readBigUInt64LE(32);
  const inodeTable = u64(head, 64);
  const dirTable = u64(head, 72);
  const fragmentTable = u64(head, 80);
  const cache = new Map<number, { data: Buffer; next: number }>();

  /** One block of tables, which is at most 8 kB when unpacked. */
  const metaBlock = async (at: number) => {
    let block = cache.get(at);
    if (block) return block;
    const header = source.read(at, 2).readUInt16LE(0);
    const length = header & 0x7fff;
    check(length <= META);
    const data = source.read(at + 2, length);
    block = {
      data: header & 0x8000 ? data : await unpackBlock(data, META),
      next: at + 2 + length,
    };
    check(cache.size < 2000);
    cache.set(at, block);
    return block;
  };

  /** Reads across blocks of a table. */
  const table = (start: number, offset: number) => {
    let at = start;
    let skip = offset;
    return async (length: number): Promise<Buffer> => {
      check(length <= MAX_FILE);
      const parts: Buffer[] = [];
      let left = length;
      let steps = 0;
      while (left > 0) {
        check(steps++ < 2000);
        const block = await metaBlock(at);
        const part = block.data.subarray(skip, skip + left);
        parts.push(part);
        left -= part.length;
        skip += part.length;
        if (left > 0) {
          skip -= block.data.length;
          at = block.next;
        }
      }
      return Buffer.concat(parts);
    };
  };

  const inodeAt = async (block: number, offset: number): Promise<Inode> => {
    const read = table(inodeTable + block, offset);
    const type = (await read(16)).readUInt16LE(0);
    const inode: Inode = {
      kind: "other",
      block: 0,
      offset: 0,
      size: 0,
      start: 0,
      fragment: 0xffffffff,
      fragmentOffset: 0,
      blocks: [],
      target: "",
    };
    const blockList = async (size: number) => {
      const whole = inode.fragment === 0xffffffff;
      const count = whole
        ? Math.ceil(size / blockSize)
        : Math.floor(size / blockSize);
      check(count <= 1024);
      const data = await read(count * 4);
      inode.blocks = Array.from({ length: count }, (_, i) =>
        data.readUInt32LE(i * 4),
      );
    };
    if (type === 1) {
      const data = await read(16);
      inode.kind = "dir";
      inode.block = data.readUInt32LE(0);
      inode.size = data.readUInt16LE(8);
      inode.offset = data.readUInt16LE(10);
    } else if (type === 8) {
      const data = await read(24);
      inode.kind = "dir";
      inode.size = data.readUInt32LE(4);
      inode.block = data.readUInt32LE(8);
      inode.offset = data.readUInt16LE(18);
    } else if (type === 2) {
      const data = await read(16);
      inode.kind = "file";
      inode.start = data.readUInt32LE(0);
      inode.fragment = data.readUInt32LE(4);
      inode.fragmentOffset = data.readUInt32LE(8);
      inode.size = data.readUInt32LE(12);
      // Only small files are ever read.
      if (inode.size <= MAX_FILE) await blockList(inode.size);
    } else if (type === 9) {
      const data = await read(40);
      inode.kind = "file";
      inode.start = u64(data, 0);
      inode.size = u64(data, 8);
      inode.fragment = data.readUInt32LE(28);
      inode.fragmentOffset = data.readUInt32LE(32);
      if (inode.size <= MAX_FILE) await blockList(inode.size);
    } else if (type === 3 || type === 10) {
      const data = await read(8);
      const length = data.readUInt32LE(4);
      check(length <= 4096);
      inode.kind = "link";
      inode.target = (await read(length)).toString("utf8");
    }
    return inode;
  };

  const entries = async (dir: Inode) => {
    const found = new Map<string, { block: number; offset: number }>();
    let left = dir.size - 3;
    check(left < MAX_FILE);
    if (left <= 0) return found;
    const read = table(dirTable + dir.block, dir.offset);
    while (left >= 12) {
      const header = await read(12);
      const count = header.readUInt32LE(0) + 1;
      const block = header.readUInt32LE(4);
      check(count <= 256);
      left -= 12;
      for (let i = 0; i < count && left > 0; i++) {
        const entry = await read(8);
        const length = entry.readUInt16LE(6) + 1;
        check(length <= 256);
        const name = (await read(length)).toString("utf8");
        found.set(name, { block, offset: entry.readUInt16LE(0) });
        left -= 8 + length;
      }
      check(found.size <= 10_000);
    }
    return found;
  };

  const rootInode = () => inodeAt(Number(root >> 16n), Number(root & 0xffffn));

  /** Follows a path and the links on it. */
  const lookUp = async (path: string): Promise<Inode | null> => {
    let parts = path.split("/").filter(Boolean);
    let dirs: Inode[] = [await rootInode()];
    let steps = 0;
    while (parts.length > 0) {
      if (steps++ > 100) return null;
      const [part = "", ...rest] = parts;
      parts = rest;
      if (part === ".") continue;
      if (part === "..") {
        if (dirs.length > 1) dirs.pop();
        continue;
      }
      const dir = dirs.at(-1);
      if (dir?.kind !== "dir") return null;
      const at = (await entries(dir)).get(part);
      if (!at) return null;
      const inode = await inodeAt(at.block, at.offset);
      if (inode.kind === "link") {
        if (inode.target.startsWith("/")) dirs = [await rootInode()];
        parts = [...inode.target.split("/").filter(Boolean), ...parts];
      } else {
        dirs.push(inode);
      }
    }
    return dirs.at(-1) ?? null;
  };

  const blockAt = async (at: number, word: number): Promise<Buffer> => {
    const length = word & 0xffffff;
    check(length <= blockSize);
    const data = source.read(at, length);
    return word & 0x1000000 ? data : unpackBlock(data, blockSize);
  };

  const fragmentData = async (index: number) => {
    check(index < fragments);
    const pointer = u64(
      source.read(fragmentTable + Math.floor(index / 512) * 8, 8),
      0,
    );
    const read = table(pointer, (index % 512) * 16);
    const entry = await read(16);
    return blockAt(u64(entry, 0), entry.readUInt32LE(8));
  };

  return {
    async read(path) {
      const inode = await lookUp(path);
      if (inode?.kind !== "file" || inode.size > MAX_FILE) return null;
      const parts: Buffer[] = [];
      let at = inode.start;
      let left = inode.size;
      for (const word of inode.blocks) {
        const length = word & 0xffffff;
        const part =
          length === 0
            ? Buffer.alloc(Math.min(blockSize, left))
            : await blockAt(at, word);
        parts.push(part.subarray(0, left));
        left -= Math.min(part.length, left);
        at += length;
      }
      if (left > 0) {
        const data = await fragmentData(inode.fragment);
        const from = inode.fragmentOffset;
        parts.push(data.subarray(from, from + left));
      }
      return Buffer.concat(parts);
    },
    async list(path) {
      const inode = await lookUp(path);
      if (inode?.kind !== "dir") return [];
      return [...(await entries(inode)).keys()].map((n) => clean(n) ?? "");
    },
  };
}
