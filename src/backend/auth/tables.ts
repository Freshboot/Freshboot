import { sqliteTable, text } from "drizzle-orm/sqlite-core";
import type { LinkInfo, Role } from "../../types/accounts.ts";

export const sessions = sqliteTable("sessions", {
  id: text().primaryKey(),
  userId: text("user_id").notNull(),
  tokenHash: text("token_hash").notNull(),
  createdAt: text("created_at").notNull(),
  lastSeenAt: text("last_seen_at").notNull(),
  address: text().notNull(),
  userAgent: text("user_agent").notNull(),
});

export const apiKeys = sqliteTable("api_keys", {
  id: text().primaryKey(),
  userId: text("user_id").notNull(),
  tokenHash: text("token_hash").notNull(),
  name: text().notNull(),
  role: text().$type<Role>().notNull(),
  /** JSON */
  addresses: text({ mode: "json" }).$type<string[]>().notNull(),
  createdAt: text("created_at").notNull(),
  expiresAt: text("expires_at"),
  lastUsedAt: text("last_used_at"),
});

export const oneTimeLinks = sqliteTable("one_time_links", {
  id: text().primaryKey(),
  kind: text().$type<LinkInfo["kind"]>().notNull(),
  tokenHash: text("token_hash").notNull(),
  role: text().$type<Role>(),
  userId: text("user_id"),
  createdBy: text("created_by"),
  createdAt: text("created_at").notNull(),
  expiresAt: text("expires_at").notNull(),
});
