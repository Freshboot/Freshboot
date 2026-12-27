import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import type { Role } from "../../types/accounts.ts";

export const users = sqliteTable("users", {
  id: text().primaryKey(),
  username: text().notNull(),
  email: text(),
  passwordHash: text("password_hash"),
  role: text().$type<Role>().notNull(),
  disabled: integer({ mode: "boolean" }).notNull(),
  createdAt: text("created_at").notNull(),
  lastSignInAt: text("last_sign_in_at"),
  lastSeenAt: text("last_seen_at"),
  /** Sealed, see SecondSteps. */
  secondStep: text("second_step"),
});
export type UserRow = typeof users.$inferSelect;
