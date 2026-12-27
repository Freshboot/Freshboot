import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import type { Host } from "../../types/api.ts";

export const hosts = sqliteTable("hosts", {
  id: text().primaryKey(),
  name: text().notNull(),
  tokenHash: text("token_hash"),
  enabled: integer({ mode: "boolean" }).notNull(),
  maxMachines: integer("max_machines"),
  createdAt: text("created_at").notNull(),
  lastSeenAt: text("last_seen_at"),
  facts: text({ mode: "json" }).$type<Host["facts"]>(),
  health: text({ mode: "json" }).$type<Host["health"]>(),
  systems: text({ mode: "json" }).$type<Host["systems"]>().notNull(),
});
export type HostRow = typeof hosts.$inferSelect;

export const acceptedLicenses = sqliteTable("accepted_licenses", {
  license: text().primaryKey(),
  by: text("accepted_by").notNull(),
  at: text("accepted_at").notNull(),
});
