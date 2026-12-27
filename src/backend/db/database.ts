import path from "node:path";
import Sqlite from "better-sqlite3";
import {
  drizzle,
  type BetterSQLite3Database,
} from "drizzle-orm/better-sqlite3";
import { migrate, readMigrations } from "./migrate.ts";

/** The database. Everything on it is synchronous. */
export type Db = BetterSQLite3Database & { $client: Sqlite.Database };

const WAIT_MS = 5000;

/**
 * Makes sure only one server uses a database. The lock is on a file of its
 * own, so commands can still open the database, and the kernel lets go of it
 * when the process dies.
 */
function lock(dir: string): Sqlite.Database {
  const file = new Sqlite(path.join(dir, "server.lock"), { timeout: WAIT_MS });
  try {
    file.exec("BEGIN EXCLUSIVE");
  } catch (error) {
    file.close();
    if ((error as { code?: string }).code !== "SQLITE_BUSY") throw error;
    throw new Error(`Another Freshboot server already uses ${dir}`, {
      cause: error,
    });
  }
  return file;
}

function open(dir: string, mustExist: boolean): Sqlite.Database {
  const sqlite = new Sqlite(path.join(dir, "freshboot.db"), {
    timeout: WAIT_MS,
    fileMustExist: mustExist,
  });
  sqlite.pragma("journal_mode = WAL");
  sqlite.pragma("synchronous = NORMAL");
  sqlite.pragma("foreign_keys = ON");
  return sqlite;
}

export interface OpenDatabase {
  db: Db;
  close(): void;
}

/** Opens the database for the server and brings it up to date. */
export function openDatabase(dir: string): OpenDatabase {
  const held = lock(dir);
  let sqlite: Sqlite.Database | undefined;
  const close = () => {
    sqlite?.close();
    held.close();
  };
  try {
    sqlite = open(dir, false);
    migrate(sqlite, readMigrations());
    return { db: drizzle(sqlite), close };
  } catch (error) {
    close();
    throw error;
  }
}

/** Opens a database that is there for a command, also while a server runs. */
export function openForCommand(dir: string): OpenDatabase {
  const sqlite = open(dir, true);
  return { db: drizzle(sqlite), close: () => sqlite.close() };
}

/**
 * Does everything or nothing. It takes the write lock at the start, so what is
 * read inside stays true until the end.
 */
export function atomic<T>(db: Db, work: () => T): T {
  return db.transaction(work, { behavior: "immediate" });
}
