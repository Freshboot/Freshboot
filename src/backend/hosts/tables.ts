import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import type { Host } from "../../types/api.ts";

export const hosts = sqliteTable("hosts", {
  id: text().primaryKey(),
  name: text().notNull(),
  /** Null for the built in one, which has a token in a file. */
  publicKey: text("public_key"),
  enabled: integer({ mode: "boolean" }).notNull(),
  maxMachines: integer("max_machines"),
  createdAt: text("created_at").notNull(),
  lastSeenAt: text("last_seen_at"),
  facts: text({ mode: "json" }).$type<Host["facts"]>(),
  health: text({ mode: "json" }).$type<Host["health"]>(),
  systems: text({ mode: "json" }).$type<Host["systems"]>().notNull(),
  joinedAt: text("joined_at"),
  joinedFrom: text("joined_from"),
});
export type HostRow = typeof hosts.$inferSelect;

export const hostJoins = sqliteTable("host_joins", {
  id: text().primaryKey(),
  name: text().notNull(),
  server: text().notNull(),
  codeHash: text("code_hash").notNull(),
  createdAt: text("created_at").notNull(),
  expiresAt: text("expires_at").notNull(),
  usedAt: text("used_at"),
});

export const acceptedLicenses = sqliteTable("accepted_licenses", {
  license: text().primaryKey(),
  by: text("accepted_by").notNull(),
  at: text("accepted_at").notNull(),
});
