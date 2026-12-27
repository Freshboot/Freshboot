import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Database } from "better-sqlite3";

export interface Migration {
  name: string;
  sql: string;
}

const NAME = /^\d{12}_[a-z0-9_]+\.sql$/;

export function readMigrations(
  dir = path.join(import.meta.dirname, "migrations"),
): Migration[] {
  return fs.readdirSync(dir).map((name) => {
    if (!NAME.test(name)) {
      throw new Error(`${name} must be named like 202612270700_accounts.sql`);
    }
    return { name, sql: fs.readFileSync(path.join(dir, name), "utf8") };
  });
}

/**
 * Applies every migration this database does not have yet, by name. One that
 * is older than the newest applied one still runs, because work that was done
 * side by side can arrive in any order.
 */
export function migrate(db: Database, migrations: Migration[]): void {
  db.exec(
    "CREATE TABLE IF NOT EXISTS migrations (name TEXT PRIMARY KEY, hash TEXT NOT NULL, applied_at TEXT NOT NULL) STRICT",
  );
  const applied = new Map(
    db
      .prepare<[], { name: string; hash: string }>(
        "SELECT name, hash FROM migrations",
      )
      .all()
      .map(({ name, hash }) => [name, hash]),
  );
  const known = new Set(migrations.map(({ name }) => name));
  for (const name of applied.keys()) {
    if (!known.has(name)) {
      throw new Error(
        `The database was made by a newer Freshboot, this one does not know ${name}`,
      );
    }
  }
  // A table can only be rebuilt with this off. The check below makes up for it.
  db.pragma("foreign_keys = OFF");
  for (const { name, sql } of migrations.toSorted((a, b) =>
    a.name < b.name ? -1 : 1,
  )) {
    const hash = createHash("sha256").update(sql).digest("hex");
    const before = applied.get(name);
    if (before === hash) continue;
    if (before !== undefined) {
      throw new Error(`${name} was changed after it was applied`);
    }
    db.transaction(() => {
      db.exec(sql);
      if ((db.pragma("foreign_key_check") as unknown[]).length > 0) {
        throw new Error(`${name} leaves rows that point at nothing`);
      }
      db.prepare("INSERT INTO migrations VALUES (?, ?, ?)").run(
        name,
        hash,
        new Date().toISOString(),
      );
    }).immediate();
  }
  db.pragma("foreign_keys = ON");
}
