/**
 * Uploads in pieces. What arrived stays, so a cut upload goes on from there,
 * also after a restart of the server.
 */
import fs from "node:fs";
import type { Readable } from "node:stream";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { count, eq, lt } from "drizzle-orm";
import { CHUNK_BYTES, type AppUpload } from "../../types/apps.ts";
import { newId } from "../crypto/tokens.ts";
import type { Db } from "../db/database.ts";
import { Problem } from "../http/errors.ts";
import type { AppStore } from "./store.ts";
import { appUploads, type AppUploadRow } from "./tables.ts";

/** An upload nobody goes on with is deleted after this long. */
const KEPT_MS = 24 * 60 * 60_000;
const CLEAN_MS = 10 * 60_000;
/** Uploads one person can have at once. */
const MAX_EACH = 50;
/** Larger than any Windows ISO. */
const MAX_ISO_BYTES = 16 * 1024 ** 3;

export class AppUploads {
  private readonly db: Db;
  private readonly store: AppStore;
  /** Uploads a piece arrives for right now. */
  private readonly busy = new Set<string>();
  private readonly cleaning: NodeJS.Timeout;

  constructor(db: Db, store: AppStore) {
    this.db = db;
    this.store = store;
    this.clean();
    this.cleaning = setInterval(() => this.clean(), CLEAN_MS).unref();
  }

  private clean() {
    const old = new Date(Date.now() - KEPT_MS).toISOString();
    const rows = this.db
      .select()
      .from(appUploads)
      .where(lt(appUploads.touchedAt, old))
      .all();
    for (const row of rows) if (!this.busy.has(row.id)) this.drop(row.id);
  }

  private row(id: string, ownerId: string): AppUploadRow {
    const row = this.db
      .select()
      .from(appUploads)
      .where(eq(appUploads.id, id))
      .get();
    if (row?.ownerId !== ownerId) {
      throw new Problem("not_found", "There is no such upload");
    }
    return row;
  }

  private here(id: string): number {
    return (
      fs.statSync(this.store.partPath(id), { throwIfNoEntry: false })?.size ?? 0
    );
  }

  private view({ id, name, size }: AppUploadRow): AppUpload {
    return { id, name, size, offset: this.here(id), chunkSize: CHUNK_BYTES };
  }

  create(ownerId: string, name: string, size: number, iso = false): AppUpload {
    const mine = this.db
      .select({ n: count() })
      .from(appUploads)
      .where(eq(appUploads.ownerId, ownerId))
      .get();
    if ((mine?.n ?? 0) >= MAX_EACH) {
      throw new Problem(
        "conflict",
        `You already have ${MAX_EACH} uploads. They are deleted after a day`,
      );
    }
    if (!iso) {
      this.store.assertFileSize(size);
      this.store.assertRoom(size);
    } else if (size > MAX_ISO_BYTES) {
      throw new Problem("too_large", "This is too large for a Windows ISO");
    } else {
      this.store.assertDisk(size);
    }
    const row = this.db
      .insert(appUploads)
      .values({
        id: newId("u"),
        ownerId,
        name,
        size,
        iso,
        touchedAt: new Date().toISOString(),
      })
      .returning()
      .get();
    fs.writeFileSync(this.store.partPath(row.id), "", { mode: 0o600 });
    return this.view(row);
  }

  get(id: string, ownerId: string): AppUpload {
    return this.view(this.row(id, ownerId));
  }

  /** Appends a piece that starts at `offset`. */
  async append(
    id: string,
    ownerId: string,
    offset: number,
    body: Readable,
  ): Promise<AppUpload> {
    const row = this.row(id, ownerId);
    if (this.busy.has(id)) {
      throw new Problem("conflict", "A piece of this upload is still arriving");
    }
    const here = this.here(id);
    if (offset !== here) {
      throw new Problem("conflict", `The upload goes on at byte ${here}`);
    }
    const most = Math.min(CHUNK_BYTES, row.size - here);
    let bytes = 0;
    const limit = new Transform({
      transform(part: Buffer, _, done) {
        bytes += part.length;
        if (bytes > most) {
          done(new Problem("too_large", "The piece is larger than announced"));
        } else done(null, part);
      },
    });
    this.busy.add(id);
    const file = this.store.partPath(id);
    try {
      await pipeline(
        body,
        limit,
        fs.createWriteStream(file, { flags: "a", flush: true }),
      );
    } catch (error) {
      if (error instanceof Problem) {
        fs.truncateSync(file, here);
        throw error;
      }
      // Cut in the middle. What is here stays.
      throw new Problem("bad_request", "The piece did not arrive completely");
    } finally {
      this.busy.delete(id);
      this.db
        .update(appUploads)
        .set({ touchedAt: new Date().toISOString() })
        .where(eq(appUploads.id, id))
        .run();
    }
    return this.view(row);
  }

  /** A finished upload, to make a build of it or to build Windows from it. */
  complete(id: string, ownerId: string, iso = false) {
    const row = this.row(id, ownerId);
    if (row.iso !== iso) {
      throw new Problem("not_found", "There is no such upload");
    }
    if (this.busy.has(id) || this.here(id) !== row.size) {
      throw new Problem(
        "conflict",
        `The upload of ${row.name} is not complete`,
      );
    }
    return { name: row.name, size: row.size, path: this.store.partPath(id) };
  }

  /** Forgets an upload and what is left of its file. */
  drop(id: string): void {
    this.db.delete(appUploads).where(eq(appUploads.id, id)).run();
    fs.rmSync(this.store.partPath(id), { force: true });
  }

  remove(id: string, ownerId: string): void {
    this.drop(this.row(id, ownerId).id);
  }

  close(): void {
    clearInterval(this.cleaning);
  }
}
