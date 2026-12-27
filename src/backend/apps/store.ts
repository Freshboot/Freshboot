/**
 * Where the files of builds are: one copy for each content, named by its hash.
 * Files on their way are in parts/.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { eq, sql } from "drizzle-orm";
import type { Db } from "../db/database.ts";
import { Problem } from "../http/errors.ts";
import type { Settings } from "../settings/settings.ts";
import { appUploads, buildFiles } from "./tables.ts";

/** This much of the disk stays free, the database needs it too. */
const SPARE_BYTES = 1024 ** 3;

const size = (bytes: number) =>
  bytes >= 1024 ** 3
    ? `${(bytes / 1024 ** 3).toFixed(1)} GB`
    : `${Math.ceil(bytes / 1024 ** 2)} MB`;

export async function sha256Of(file: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const part of fs.createReadStream(file))
    hash.update(part as Buffer);
  return hash.digest("hex");
}

export class AppStore {
  private readonly blobs: string;
  readonly parts: string;
  private readonly db: Db;
  private readonly settings: Settings;
  /** Bytes a download in progress has asked for. */
  private readonly reserved = new Map<string, number>();

  constructor(dir: string, db: Db, settings: Settings) {
    this.blobs = path.join(dir, "blobs");
    this.parts = path.join(dir, "parts");
    this.db = db;
    this.settings = settings;
    for (const one of [this.blobs, this.parts]) {
      fs.mkdirSync(one, { recursive: true, mode: 0o700 });
    }
    this.sweep();
  }

  /** Removes what a crash left behind. */
  private sweep() {
    const uploads = new Set(
      this.db
        .select({ id: appUploads.id })
        .from(appUploads)
        .all()
        .map(({ id }) => id),
    );
    for (const name of fs.readdirSync(this.parts)) {
      if (!uploads.has(name)) fs.rmSync(this.partPath(name), { force: true });
    }
    this.release(fs.readdirSync(this.blobs));
  }

  pathOf(sha256: string): string {
    return path.join(this.blobs, sha256);
  }

  partPath(id: string): string {
    return path.join(this.parts, id);
  }

  get limitBytes(): number {
    return this.settings.get("apps.maxStorageGb") * 1024 ** 3;
  }

  get maxFileBytes(): number {
    return this.settings.get("apps.maxFileMb") * 1024 ** 2;
  }

  /** What builds use, with what is promised to files that are on their way. */
  usedBytes(): number {
    const kept = this.db.get<{ bytes: number | null }>(
      sql`SELECT SUM(size) AS bytes FROM
        (SELECT DISTINCT sha256, size FROM build_files WHERE state = 'ready')`,
    );
    const coming = this.db
      .select({ bytes: sql<number | null>`SUM(${appUploads.size})` })
      .from(appUploads)
      .where(eq(appUploads.iso, false))
      .get();
    let downloads = 0;
    for (const bytes of this.reserved.values()) downloads += bytes;
    return (kept?.bytes ?? 0) + (coming?.bytes ?? 0) + downloads;
  }

  assertFileSize(bytes: number): void {
    if (bytes > this.maxFileBytes) {
      throw new Problem(
        "too_large",
        `The file is larger than ${size(this.maxFileBytes)}, the limit for builds`,
      );
    }
  }

  /** Throws when this many more bytes do not fit. */
  assertRoom(more: number): void {
    const used = this.usedBytes();
    if (used + more > this.limitBytes) {
      throw new Problem(
        "too_large",
        `The storage for apps is full (${size(used)} of ${size(this.limitBytes)} used). Delete builds or ask an admin to raise the limit`,
      );
    }
    this.assertDisk(more);
  }

  assertDisk(more: number): void {
    const { bavail, bsize } = fs.statfsSync(this.parts);
    if (more > bavail * bsize - SPARE_BYTES) {
      throw new Problem("too_large", "The disk of the server is full");
    }
  }

  /** Holds room for a download. Call it again as it grows. */
  reserve(id: string, bytes: number): void {
    const more = bytes - (this.reserved.get(id) ?? 0);
    if (more > 0) this.assertRoom(more);
    this.reserved.set(id, bytes);
  }

  unreserve(id: string): void {
    this.reserved.delete(id);
  }

  /** Moves a file from parts/ to its place. */
  keep(part: string, sha256: string): string {
    const to = this.pathOf(sha256);
    if (fs.existsSync(to)) fs.rmSync(part, { force: true });
    else fs.renameSync(part, to);
    return to;
  }

  /** Deletes those of these files that no build has any more. */
  release(hashes: Iterable<string | null>): void {
    for (const sha256 of new Set(hashes)) {
      if (!sha256) continue;
      const used = this.db
        .select({ id: buildFiles.id })
        .from(buildFiles)
        .where(eq(buildFiles.sha256, sha256))
        .get();
      if (!used) fs.rmSync(this.pathOf(sha256), { force: true });
    }
  }
}
