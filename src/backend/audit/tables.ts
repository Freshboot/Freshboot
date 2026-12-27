import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import type { AuditEntry } from "../../types/audit.ts";

export const auditLog = sqliteTable("audit_log", {
  id: integer().primaryKey(),
  time: text().notNull(),
  userId: text("user_id"),
  username: text(),
  via: text().$type<AuditEntry["via"]>().notNull(),
  action: text().notNull(),
  targetType: text("target_type"),
  targetId: text("target_id"),
  targetName: text("target_name"),
  /** JSON */
  details: text().notNull(),
  address: text(),
  ok: integer({ mode: "boolean" }).notNull(),
  hash: text().notNull(),
});

/** The last entry that was removed for its age. */
export const auditStart = sqliteTable("audit_start", {
  one: integer().primaryKey(),
  id: integer().notNull(),
  hash: text().notNull(),
});

export const auditHead = sqliteTable("audit_head", {
  one: integer().primaryKey(),
  id: integer().notNull(),
  hash: text().notNull(),
});
