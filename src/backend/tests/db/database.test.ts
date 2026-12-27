import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Sqlite from "better-sqlite3";
import { getTableConfig, SQLiteTable } from "drizzle-orm/sqlite-core";
import { expect, it, onTestFinished } from "vitest";
import { openDatabase } from "../../db/database.ts";
import { migrate, readMigrations, type Migration } from "../../db/migrate.ts";

const memory = () => new Sqlite(":memory:");
const backend = path.resolve(import.meta.dirname, "../..");

function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "freshboot-db-"));
  onTestFinished(() => fs.rmSync(dir, { recursive: true }));
  return dir;
}

const schemaOf = (db: Sqlite.Database) =>
  db.prepare("SELECT name, sql FROM sqlite_schema ORDER BY name").all() as {
    name: string;
    sql: string | null;
  }[];

const apples: Migration = {
  name: "202701010900_apples.sql",
  sql: "CREATE TABLE apples (id TEXT PRIMARY KEY) STRICT;",
};
const pears: Migration = {
  name: "202701010800_pears.sql",
  sql: "CREATE TABLE pears (id TEXT PRIMARY KEY) STRICT;",
};

it("does not care in which order independent work arrives", () => {
  const [one, two, three] = [memory(), memory(), memory()];
  migrate(one, [apples]);
  migrate(one, [apples, pears]);
  migrate(two, [pears]);
  migrate(two, [apples, pears]);
  migrate(three, [apples, pears]);
  expect(schemaOf(one)).toEqual(schemaOf(two));
  expect(schemaOf(one)).toEqual(schemaOf(three));
  expect(schemaOf(one).map(({ name }) => name)).toContain("pears");
});

it("takes our own migrations one at a time or all at once", () => {
  const all = readMigrations();
  const [atOnce, inSteps] = [memory(), memory()];
  migrate(atOnce, all);
  migrate(atOnce, all);
  const sorted = all.toSorted((a, b) => (a.name < b.name ? -1 : 1));
  for (let i = 1; i <= sorted.length; i++) {
    migrate(inSteps, sorted.slice(0, i));
  }
  expect(schemaOf(inSteps)).toEqual(schemaOf(atOnce));
});

it("stops at what would lose data", () => {
  const db = memory();
  migrate(db, [apples]);
  expect(() => migrate(db, [])).toThrow("newer Freshboot");
  expect(() => migrate(db, [{ ...apples, sql: "SELECT 1" }])).toThrow(
    "was changed",
  );
  const broken = {
    name: "202701011000_broken.sql",
    sql: "CREATE TABLE plums (id TEXT); CREATE TABLE plums (id TEXT);",
  };
  expect(() => migrate(db, [apples, broken])).toThrow("plums");
  expect(schemaOf(db).map(({ name }) => name)).not.toContain("plums");
  const dangling = {
    name: "202701011100_dangling.sql",
    sql: "CREATE TABLE a (id TEXT REFERENCES apples (id)); INSERT INTO a VALUES ('x');",
  };
  expect(() => migrate(db, [apples, dangling])).toThrow("point at nothing");
});

it("only takes names with a time", () => {
  const dir = tempDir();
  fs.writeFileSync(path.join(dir, "0001_users.sql"), "");
  expect(() => readMigrations(dir)).toThrow("must be named like");
});

it("has the same columns in the code and in the database", async () => {
  const db = memory();
  migrate(db, readMigrations());
  const files = fs
    .readdirSync(backend, { recursive: true })
    .map(String)
    .filter((file) => path.basename(file) === "tables.ts");
  const inCode = new Map<string, object[]>();
  for (const file of files) {
    const module = await import(path.join(backend, file));
    for (const table of Object.values(module)) {
      if (!(table instanceof SQLiteTable)) continue;
      const { name, columns } = getTableConfig(table);
      inCode.set(
        name,
        columns.map((column) => ({
          name: column.name,
          type: column.getSQLType().toUpperCase(),
          notNull: column.notNull || column.primary,
        })),
      );
    }
  }
  const inDatabase = new Map(
    schemaOf(db)
      .filter(({ sql }) => sql?.startsWith("CREATE TABLE"))
      .filter(({ name }) => name !== "migrations")
      .map(({ name }) => [
        name,
        (
          db.pragma(`table_info(${name})`) as {
            name: string;
            type: string;
            notnull: number;
            pk: number;
          }[]
        ).map((column) => ({
          name: column.name,
          type: column.type,
          notNull: column.notnull === 1 || column.pk === 1,
        })),
      ]),
  );
  expect(inCode.size).toBeGreaterThan(5);
  expect(Object.fromEntries(inCode)).toEqual(Object.fromEntries(inDatabase));
});

it("lets one server use a database, until it dies", async () => {
  const dir = tempDir();
  const other = spawn(
    process.execPath,
    [
      "--expose-gc",
      "--input-type=module",
      "-e",
      `import { openDatabase } from ${JSON.stringify(path.join(backend, "db/database.ts"))};
       openDatabase(${JSON.stringify(dir)});
       // Nothing points at it now, and it has to hold anyway.
       for (let i = 0; i < 3; i++) {
         globalThis.gc();
         await new Promise((done) => setTimeout(done, 20));
       }
       console.log("open");
       setInterval(() => {}, 1000);`,
    ],
    { stdio: ["ignore", "pipe", "inherit"] },
  );
  onTestFinished(() => void other.kill("SIGKILL"));
  await once(other.stdout, "data");
  expect(() => openDatabase(dir, 100)).toThrow("Another Freshboot server");
  other.kill("SIGKILL");
  await once(other, "exit");
  const { db, close } = openDatabase(dir);
  expect(db.$client.pragma("foreign_keys", { simple: true })).toBe(1);
  expect(db.$client.pragma("journal_mode", { simple: true })).toBe("wal");
  close();
}, 20_000);
