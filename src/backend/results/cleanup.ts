/** Removes old results so the disk does not fill up. */
import fs from "node:fs";
import path from "node:path";
import { and, asc, eq, isNotNull } from "drizzle-orm";
import type { AuditLog } from "../audit/audit.ts";
import { log } from "../log.ts";
import type { Records } from "../machines/records.ts";
import { tests as testTable, type TestRow } from "../machines/tables.ts";
import type { Tests } from "../machines/tests.ts";
import type { Settings } from "../settings/settings.ts";
import type { Artifacts } from "./artifacts.ts";

const EVERY_MS = 60 * 60_000;
const GB = 1024 ** 3;

interface Parts {
  dir: string;
  records: Records;
  tests: Tests;
  artifacts: Artifacts;
  settings: Settings;
  audit: AuditLog;
}

export class Cleanup {
  private readonly parts: Parts;
  private readonly timer: NodeJS.Timeout;

  constructor(parts: Parts) {
    this.parts = parts;
    this.timer = setInterval(() => this.run(), EVERY_MS).unref();
  }

  /**
   * Removes finished tests that are too old, then the oldest ones until the
   * files fit. Pinned ones and those with open machines stay.
   */
  run(now = Date.now()): void {
    const { records, settings, artifacts, tests } = this.parts;
    const sizes = artifacts.sizes();
    let total = [...sizes.values()].reduce((all, size) => all + size, 0);
    const limit = settings.get("results.maxStorageGb") * GB;
    const finished = records.db
      .select()
      .from(testTable)
      .where(and(isNotNull(testTable.endedAt), eq(testTable.pinned, false)))
      .orderBy(asc(testTable.endedAt), asc(testTable.id))
      .all();
    for (const row of finished) {
      const bytes = sizes.get(row.id) ?? 0;
      const until = tests.keptUntil(row);
      if (until !== null && Date.parse(until) <= now) {
        this.remove(row, "age", bytes);
      } else if (total > limit && bytes > 0) {
        this.remove(row, "size", bytes);
      } else continue;
      total -= bytes;
    }
    this.removeLeftovers();
  }

  private remove(row: TestRow, reason: "age" | "size", bytes: number) {
    const { tests, artifacts, audit } = this.parts;
    tests.remove(row, "");
    artifacts.removeOf(row.id);
    log.info("removed old results", { test: row.id, reason, bytes });
    audit.write(
      { caller: { kind: "command" }, client: null },
      {
        action: "results.removed",
        target: { type: "test", id: row.id, name: row.name },
        details: { reason, bytes },
      },
    );
  }

  /** Folders a crash left, of a deleted test or of a clip that was cut. */
  private removeLeftovers() {
    const { dir, records } = this.parts;
    for (const name of fs.readdirSync(dir)) {
      const folder = path.join(dir, name);
      // Those that begin with a dot are clips, which may be on their way still.
      if (name.startsWith(".")) {
        const made = fs.statSync(folder, { throwIfNoEntry: false })?.mtimeMs;
        if (made === undefined || Date.now() - made < EVERY_MS) continue;
      } else if (records.findTest(name)) continue;
      fs.rmSync(folder, { recursive: true, force: true });
      log.info("removed files without a test", { folder: name });
    }
  }

  close(): void {
    clearInterval(this.timer);
  }
}
