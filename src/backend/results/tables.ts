import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import type { KeptFile } from "../../types/tests.ts";

export const artifacts = sqliteTable("artifacts", {
  id: text().primaryKey(),
  machineId: text("machine_id").notNull(),
  hostId: text("host_id").notNull(),
  hostArtifactId: text("host_artifact_id").notNull(),
  run: integer().notNull(),
  kind: text().$type<KeptFile["kind"]>().notNull(),
  name: text().notNull(),
  /** How much of it is here, while it grows. */
  size: integer().notNull(),
  sha256: text().notNull(),
  at: text().notNull(),
  state: text()
    .$type<"growing" | "complete" | "incomplete">()
    .notNull()
    .default("complete"),
  moment: text().$type<NonNullable<KeptFile["moment"]>>(),
  copyOf: text("copy_of"),
  byId: text("by_id"),
});
export type ArtifactRow = typeof artifacts.$inferSelect;
