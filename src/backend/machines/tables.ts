import {
  integer,
  primaryKey,
  sqliteTable,
  text,
} from "drizzle-orm/sqlite-core";
import type { MachineState } from "../../types/machines.ts";
import type { Connection } from "../../types/network.ts";
import type {
  Machine,
  Mark,
  Operation,
  OperationKind,
  OperationState,
  TestedApp,
  TestSetup,
  TimelineEntry,
} from "../../types/tests.ts";

export type KeptMark = Omit<Mark, "by"> & { byId: string | null };

/** What may be gone later, so results keep their own copy. */
export interface About {
  app: TestedApp | null;
  hostName: string | null;
  systemBuiltAt: string | null;
  /** Private addresses it was allowed to reach. */
  privateAccess?: Machine["privateAccess"];
}

export const tests = sqliteTable("tests", {
  id: text().primaryKey(),
  name: text().notNull(),
  ownerId: text("owner_id"),
  private: integer({ mode: "boolean" }).notNull(),
  setup: text({ mode: "json" }).$type<TestSetup>().notNull(),
  createdAt: text("created_at").notNull(),
  endedAt: text("ended_at"),
  /** The app of the build it tests. */
  appId: text("app_id"),
  /** Opened by itself for a new release, people go first. */
  auto: integer({ mode: "boolean" }).notNull().default(false),
  mark: text({ mode: "json" }).$type<KeptMark>(),
  pinned: integer({ mode: "boolean" }).notNull().default(false),
  ownerName: text("owner_name"),
  /** The key a script sent, and the hash of what it asked for with it. */
  idempotencyKey: text("idempotency_key"),
  idempotencyHash: text("idempotency_hash"),
});
export type TestRow = typeof tests.$inferSelect;

export const machines = sqliteTable("machines", {
  /** Also the order in the queue. */
  number: integer().primaryKey(),
  id: text().notNull(),
  testId: text("test_id").notNull(),
  /** Null while it waits for room. */
  hostId: text("host_id"),
  systemId: text("system_id").notNull(),
  system: text({ mode: "json" }).$type<Machine["system"]>().notNull(),
  cpus: integer().notNull(),
  memoryMb: integer("memory_mb").notNull(),
  run: integer().notNull(),
  state: text({ mode: "json" }).$type<MachineState>().notNull(),
  failure: text({ mode: "json" }).$type<Machine["failure"]>(),
  network: text({ mode: "json" }).$type<Machine["network"]>().notNull(),
  lifetimeSeconds: integer("lifetime_seconds").notNull(),
  closeAsked: integer("close_asked", { mode: "boolean" }).notNull(),
  createdAt: text("created_at").notNull(),
  closesAt: text("closes_at"),
  endedAt: text("ended_at"),
  /** The file of the build that goes on it. */
  buildFile: text("build_file"),
  mark: text({ mode: "json" }).$type<KeptMark>(),
  about: text({ mode: "json" }).$type<About>(),
  droppedConnections: integer("dropped_connections").notNull().default(0),
});
export type MachineRow = typeof machines.$inferSelect;

export const operations = sqliteTable("operations", {
  id: text().primaryKey(),
  machineId: text("machine_id").notNull(),
  run: integer().notNull(),
  kind: text().$type<OperationKind>().notNull(),
  subject: text().notNull(),
  state: text().$type<OperationState>().notNull(),
  byId: text("by_id"),
  startedAt: text("started_at").notNull(),
  giveUpAt: text("give_up_at").notNull(),
  endedAt: text("ended_at"),
  error: text({ mode: "json" }).$type<Operation["error"]>(),
  result: text({ mode: "json" }).$type<Operation["result"]>(),
});
export type OperationRow = typeof operations.$inferSelect;

export const timeline = sqliteTable("timeline", {
  id: integer().primaryKey(),
  machineId: text("machine_id").notNull(),
  run: integer().notNull(),
  what: text().$type<TimelineEntry["what"]>().notNull(),
  at: text().notNull(),
  endedAt: text("ended_at"),
  message: text(),
  byId: text("by_id"),
  state: text({ mode: "json" }).$type<MachineState>(),
  /** The time of a state as the host said it, to find out what is missing. */
  hostAt: text("host_at"),
  operationId: text("operation_id"),
  /** The name of the key when an AI agent did it. */
  agent: text(),
});
export type TimelineRow = typeof timeline.$inferSelect;

export const connections = sqliteTable(
  "connections",
  {
    machineId: text("machine_id").notNull(),
    run: integer().notNull(),
    id: integer().notNull(),
    seq: integer().notNull(),
    at: text().notNull(),
    endedAt: text("ended_at"),
    protocol: text().$type<Connection["protocol"]>().notNull(),
    address: text().notNull(),
    port: integer().notNull(),
    name: text(),
    bytesUp: integer("bytes_up").notNull(),
    bytesDown: integer("bytes_down").notNull(),
    allowed: integer({ mode: "boolean" }).notNull(),
    reason: text(),
    system: integer({ mode: "boolean" }),
  },
  (table) => [primaryKey({ columns: [table.machineId, table.run, table.id] })],
);
