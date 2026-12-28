import { blob, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import type {
  BuildCi,
  BuildFileState,
  BuildSource,
  BuildState,
  FileInfo,
  OpenSettings,
} from "../../types/apps.ts";
import type { ErrorBody } from "../../types/common.ts";
import type { Icon } from "./read/source.ts";

/** A file name pattern people picked, from the build with this number on. */
export interface Rule {
  pattern: string;
  since: number;
}

export const apps = sqliteTable("apps", {
  id: text().primaryKey(),
  name: text().notNull(),
  ownerId: text("owner_id"),
  private: integer({ mode: "boolean" }).notNull(),
  key: text().notNull(),
  keepBuilds: integer("keep_builds"),
  lastNumber: integer("last_number").notNull(),
  icon: blob({ mode: "buffer" }),
  iconType: text("icon_type").$type<Icon["type"]>(),
  install: text({ mode: "json" })
    .$type<Record<string, OpenSettings>>()
    .notNull(),
  rules: text({ mode: "json" }).$type<Record<string, Rule>>().notNull(),
  createdAt: text("created_at").notNull(),
});
export type AppRow = typeof apps.$inferSelect;

export const builds = sqliteTable("builds", {
  id: text().primaryKey(),
  appId: text("app_id").notNull(),
  number: integer().notNull(),
  version: text(),
  notes: text().notNull(),
  state: text().$type<BuildState>().notNull(),
  error: text({ mode: "json" }).$type<ErrorBody>(),
  source: text({ mode: "json" }).$type<BuildSource>().notNull(),
  url: text(),
  chosen: text({ mode: "json" }).$type<Record<string, string>>().notNull(),
  byId: text("by_id"),
  createdAt: text("created_at").notNull(),
  ci: text({ mode: "json" }).$type<BuildCi>(),
});
export type BuildRow = typeof builds.$inferSelect;

export const buildFiles = sqliteTable("build_files", {
  id: text().primaryKey(),
  buildId: text("build_id").notNull(),
  position: integer().notNull(),
  name: text().notNull(),
  size: integer(),
  sha256: text(),
  url: text(),
  fetchUrl: text("fetch_url"),
  state: text().$type<BuildFileState>().notNull(),
  error: text({ mode: "json" }).$type<ErrorBody>(),
  info: text({ mode: "json" }).$type<FileInfo>().notNull(),
  /** Of a release file, changes when its content does. Not for people. */
  version: text(),
});
export type BuildFileRow = typeof buildFiles.$inferSelect;

export const appUploads = sqliteTable("app_uploads", {
  id: text().primaryKey(),
  ownerId: text("owner_id").notNull(),
  name: text().notNull(),
  size: integer().notNull(),
  touchedAt: text("touched_at").notNull(),
  /** A Windows ISO, which is not part of the apps. */
  iso: integer({ mode: "boolean" }).notNull().default(false),
});
export type AppUploadRow = typeof appUploads.$inferSelect;

export const githubTokens = sqliteTable("github_tokens", {
  userId: text("user_id").primaryKey(),
  sealed: text().notNull(),
});
