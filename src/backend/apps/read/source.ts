/**
 * Reading a file from somebody we don't know. Every read is checked and has a
 * limit, so a broken or hostile file ends in an error and never in a loop or a
 * full memory.
 */
import fs from "node:fs";
import type { Arch, InstallerKind, PackageKind } from "../../../types/apps.ts";

/** The most one read gives. */
export const MAX_READ = 64 * 1024 * 1024;

/** A file that is broken or not what it seems. */
export class BadFile extends Error {
  constructor(message = "The file is broken") {
    super(message);
    this.name = "BadFile";
  }
}

/** Random access to bytes, in a file or in memory. */
export interface Source {
  readonly size: number;
  /** Exactly this many bytes. Throws when they are not all there. */
  read(offset: number, length: number): Buffer;
}

export function check(condition: unknown): asserts condition {
  if (!condition) throw new BadFile();
}

function assertInside(size: number, offset: number, length: number) {
  check(
    Number.isSafeInteger(offset) &&
      Number.isSafeInteger(length) &&
      offset >= 0 &&
      length >= 0 &&
      length <= MAX_READ &&
      offset + length <= size,
  );
}

export function bufferSource(data: Buffer): Source {
  return {
    size: data.length,
    read(offset, length) {
      assertInside(data.length, offset, length);
      return data.subarray(offset, offset + length);
    },
  };
}

export function fileSource(fd: number): Source {
  const { size } = fs.fstatSync(fd);
  return {
    size,
    read(offset, length) {
      assertInside(size, offset, length);
      const data = Buffer.alloc(length);
      let done = 0;
      while (done < length) {
        const got = fs.readSync(fd, data, done, length - done, offset + done);
        check(got > 0);
        done += got;
      }
      return data;
    },
  };
}

/** Part of another source. */
export function slice(
  source: Source,
  start: number,
  size: number = source.size - start,
): Source {
  check(start >= 0 && size >= 0 && start + size <= source.size);
  return {
    size,
    read(offset, length) {
      assertInside(size, offset, length);
      return source.read(start + offset, length);
    },
  };
}

/** The first bytes, as many as there are. */
export const head = (source: Source, length: number): Buffer =>
  source.read(0, Math.min(length, source.size));

/** Where a 64 bit number is used as a size or place. */
export function u64(data: Buffer, offset: number): number {
  const value = Number(data.readBigUInt64LE(offset));
  check(Number.isSafeInteger(value));
  return value;
}

// Control characters and the marks that turn the writing direction around.
const unprintable =
  // eslint-disable-next-line no-control-regex
  /[\u0000-\u001f\u007f\u200e\u200f\u202a-\u202e\u2066-\u2069]+/g;

/** Text from a file, short and on one line. */
export function clean(text: string | undefined | null): string | null {
  const plain = text?.replace(unprintable, " ").trim().slice(0, 200);
  return plain || null;
}

export interface Icon {
  type: "image/png" | "image/x-icon" | "image/webp";
  data: Buffer;
}

export const MAX_ICON = 1024 * 1024;

/** A picture a browser shows without running anything, told by its bytes. */
export function iconOf(data: Buffer | undefined | null): Icon | null {
  if (!data || data.length < 16 || data.length > MAX_ICON) return null;
  if (data.readUInt32BE(0) === 0x89504e47) return { type: "image/png", data };
  if (data.readUInt32LE(0) === 0x00010000) {
    return { type: "image/x-icon", data };
  }
  if (
    data.toString("latin1", 0, 4) === "RIFF" &&
    data.toString("latin1", 8, 12) === "WEBP"
  ) {
    return { type: "image/webp", data };
  }
  return null;
}

/** What a reader found. What it did not is null. */
export interface Found {
  kind: PackageKind;
  installer: InstallerKind | null;
  os: "windows" | "linux" | "android" | "macos" | "other" | null;
  arch: Arch | null;
  name: string | null;
  identifier: string | null;
  version: string | null;
  minOs: string | null;
  icon: Icon | null;
}

export const found = (kind: PackageKind, more: Partial<Found> = {}): Found => ({
  kind,
  installer: null,
  os: null,
  arch: null,
  name: null,
  identifier: null,
  version: null,
  minOs: null,
  icon: null,
  ...more,
});
