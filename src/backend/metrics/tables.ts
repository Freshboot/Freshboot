import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

export const metricsToken = sqliteTable("metrics_token", {
  one: integer().primaryKey(),
  tokenHash: text("token_hash").notNull(),
  createdAt: text("created_at").notNull(),
});
