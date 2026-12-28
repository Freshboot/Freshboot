import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { readFile, type ReadResult } from "../apps/read/index.ts";
import { sha256Of } from "../apps/store.ts";
import type { Upload } from "../../types/tests.ts";
import { newId } from "../crypto/tokens.ts";
import { Problem } from "../http/errors.ts";
import type { LocalFile } from "./host-files.ts";

const KEPT_MS = 6 * 60 * 60_000;
const CLEAN_MS = 10 * 60_000;
const MAX_BYTES = 32 * 1024 ** 3;
/** This much of the disk stays free, the database needs it too. */
const SPARE_BYTES = 1024 ** 3;
/** Uploads one person can have at once. */
const MAX_EACH = 50;

interface Kept extends LocalFile {
  id: string;
  ownerId: string;
  deletedAt: number;
}

/**
 * Files people send for a machine. They stay for some hours and are gone after
 * a restart.
 */
export class Uploads {
  private readonly dir: string;
  private readonly kept = new Map<string, Kept>();
  /** How many each person sends right now. */
  private readonly arriving = new Map<string, number>();
  private readonly cleaning: NodeJS.Timeout;

  constructor(dir: string) {
    this.dir = dir;
    for (const name of fs.readdirSync(dir)) {
      fs.rmSync(path.join(dir, name), { recursive: true });
    }
    this.cleaning = setInterval(() => this.clean(), CLEAN_MS).unref();
  }

  private clean() {
    const now = Date.now();
    for (const { id, path: file, deletedAt } of this.kept.values()) {
      if (deletedAt > now) continue;
      this.kept.delete(id);
      fs.rmSync(file, { force: true });
    }
  }

  private countOf(ownerId: string) {
    const here = [...this.kept.values()].filter(
      (one) => one.ownerId === ownerId,
    );
    return here.length + (this.arriving.get(ownerId) ?? 0);
  }

  /** Takes a file. `size` is what the caller says it is, when they do. */
  async receive(
    ownerId: string,
    name: string,
    body: Readable,
    size: number | undefined,
  ): Promise<Upload> {
    if (this.countOf(ownerId) >= MAX_EACH) {
      throw new Problem(
        "conflict",
        `You already have ${MAX_EACH} uploads. They are deleted after some hours`,
      );
    }
    const { bavail, bsize } = fs.statfsSync(this.dir);
    const room = Math.min(MAX_BYTES, bavail * bsize - SPARE_BYTES);
    const assertFits = (bytes: number) => {
      if (bytes > room) {
        throw new Problem("too_large", "There is no room for this file");
      }
    };
    assertFits(size ?? 0);

    const id = newId("f");
    const file = path.join(this.dir, id);
    const hash = createHash("sha256");
    let bytes = 0;
    const count = new Transform({
      transform(part: Buffer, _, done) {
        bytes += part.length;
        hash.update(part);
        try {
          assertFits(bytes);
          done(null, part);
        } catch (error) {
          done(error as Error);
        }
      },
    });
    this.arriving.set(ownerId, (this.arriving.get(ownerId) ?? 0) + 1);
    try {
      await pipeline(body, count, fs.createWriteStream(file, { mode: 0o600 }));
    } catch (error) {
      fs.rmSync(file, { force: true });
      if (error instanceof Problem) throw error;
      throw new Problem("bad_request", "The file did not arrive completely");
    } finally {
      const left = (this.arriving.get(ownerId) ?? 1) - 1;
      if (left > 0) this.arriving.set(ownerId, left);
      else this.arriving.delete(ownerId);
    }
    const sha256 = hash.digest("hex");
    return this.keep({ id, ownerId, name, size: bytes, sha256, path: file });
  }

  /** Takes over a file that arrived in pieces. */
  async adopt(
    ownerId: string,
    { name, size, path: from }: { name: string; size: number; path: string },
  ): Promise<Upload> {
    const sha256 = await sha256Of(from);
    const id = newId("f");
    const file = path.join(this.dir, id);
    fs.renameSync(from, file);
    return this.keep({ id, ownerId, name, size, sha256, path: file });
  }

  private keep(upload: Omit<Kept, "deletedAt">): Upload {
    const kept: Kept = { ...upload, deletedAt: Date.now() + KEPT_MS };
    this.kept.set(kept.id, kept);
    return { ...kept, deletedAt: new Date(kept.deletedAt).toISOString() };
  }

  /** An upload of this person. */
  get(id: string, ownerId: string): LocalFile {
    const kept = this.kept.get(id);
    if (kept?.ownerId !== ownerId) {
      throw new Problem("not_found", "There is no such file");
    }
    return kept;
  }

  /** What is in an upload. Null when that can't be read. */
  async read(id: string, ownerId: string): Promise<ReadResult> {
    const { path: file, name } = this.get(id, ownerId);
    return readFile(file, name);
  }

  close(): void {
    clearInterval(this.cleaning);
  }
}
