import {
  integer,
  primaryKey,
  sqliteTable,
  text,
} from "drizzle-orm/sqlite-core";
import type {
  FollowTest,
  NoticeData,
  NoticeKind,
  WebhookFormat,
} from "../../types/follow.ts";
import type { ProviderKind, Release } from "../apps/providers/types.ts";

export const follows = sqliteTable("follows", {
  appId: text("app_id").primaryKey(),
  kind: text().$type<ProviderKind>().notNull(),
  base: text().notNull(),
  api: text().notNull(),
  path: text().notNull(),
  prereleases: integer({ mode: "boolean" }).notNull(),
  tagPattern: text("tag_pattern").notNull(),
  token: text(),
  minutes: integer().notNull(),
  test: text({ mode: "json" }).$type<FollowTest>(),
  since: text(),
  validator: text(),
  listing: text({ mode: "json" }).$type<Release[]>().notNull(),
  checkedAt: text("checked_at"),
  nextAt: text("next_at").notNull(),
  error: text(),
  failures: integer().notNull().default(0),
  message: text(),
});
export type FollowRow = typeof follows.$inferSelect;

export const followReleases = sqliteTable(
  "follow_releases",
  {
    appId: text("app_id").notNull(),
    tag: text().notNull(),
    skipped: integer({ mode: "boolean" }).notNull(),
    built: text(),
    seen: text(),
    seenAt: text("seen_at"),
    buildId: text("build_id"),
    pending: integer({ mode: "boolean" }).notNull().default(false),
    testId: text("test_id"),
  },
  (table) => [primaryKey({ columns: [table.appId, table.tag] })],
);
export type FollowReleaseRow = typeof followReleases.$inferSelect;

export const webhooks = sqliteTable("webhooks", {
  scope: text().primaryKey(),
  appId: text("app_id"),
  format: text().$type<WebhookFormat>().notNull(),
  url: text().notNull(),
  error: text(),
  sentAt: text("sent_at"),
});

export const notices = sqliteTable("notices", {
  id: text().primaryKey(),
  /** Null for a notice about the server, which goes to the admins. */
  appId: text("app_id"),
  kind: text().$type<NoticeKind>().notNull(),
  data: text({ mode: "json" }).$type<NoticeData>().notNull(),
  path: text().notNull(),
  createdAt: text("created_at").notNull(),
});
