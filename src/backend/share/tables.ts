import { sqliteTable, text } from "drizzle-orm/sqlite-core";
import type { ShareTerms } from "../../types/share.ts";

export const shares = sqliteTable("shares", {
  id: text().primaryKey(),
  tokenHash: text("token_hash").notNull(),
  /** The name of what it shares, as it was then. */
  name: text().notNull(),
  terms: text({ mode: "json" }).$type<ShareTerms>().notNull(),
  byId: text("by_id").notNull(),
  testId: text("test_id"),
  /** Null shares every machine of the test. */
  machineId: text("machine_id"),
  buildId: text("build_id"),
  passwordHash: text("password_hash"),
  createdAt: text("created_at").notNull(),
  expiresAt: text("expires_at").notNull(),
  lastUsedAt: text("last_used_at"),
});
export type ShareRow = typeof shares.$inferSelect;

export const shareGuests = sqliteTable("share_guests", {
  id: text().primaryKey(),
  shareId: text("share_id").notNull(),
  tokenHash: text("token_hash").notNull(),
  name: text().notNull(),
  userId: text("user_id"),
  sessionId: text("session_id"),
  createdAt: text("created_at").notNull(),
  lastSeenAt: text("last_seen_at").notNull(),
});
export type GuestRow = typeof shareGuests.$inferSelect;

export const shareStarts = sqliteTable("share_starts", {
  id: text().primaryKey(),
  shareId: text("share_id").notNull(),
  guestId: text("guest_id"),
  testId: text("test_id"),
  network: text().notNull(),
  at: text().notNull(),
});
