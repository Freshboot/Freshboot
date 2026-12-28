import { EventEmitter } from "node:events";
import { and, asc, desc, eq, gt, isNull, or, type SQL } from "drizzle-orm";
import type { z } from "zod";
import type { PageQuery } from "../../types/api.ts";
import type { MachineState } from "../../types/machines.ts";
import type {
  Machine,
  Mark,
  OperationNews,
  Person,
  TimelineEntry,
} from "../../types/tests.ts";
import { can, type Caller } from "../auth/permissions.ts";
import type { Db } from "../db/database.ts";
import type { EventBus } from "../events/bus.ts";
import type { HostRegistry } from "../hosts/registry.ts";
import { Problem } from "../http/errors.ts";
import type { Users } from "../users/users.ts";
import { actingAgent } from "./agent.ts";
import {
  machines,
  operations,
  tests,
  timeline,
  type KeptMark,
  type MachineRow,
  type OperationRow,
  type TestRow,
  type TimelineRow,
} from "./tables.ts";

/** What is only true right now and not worth keeping. */
type Live = Pick<
  Machine,
  "progress" | "closingSoon" | "control" | "viewers" | "recording"
>;

const nothing: Live = {
  progress: null,
  closingSoon: null,
  control: null,
  viewers: 0,
  recording: false,
};

type Note = Omit<typeof timeline.$inferInsert, "id" | "machineId" | "run">;

interface Parts {
  db: Db;
  events: EventBus;
  hosts: HostRegistry;
  users: Users;
}

const byTime = [asc(timeline.at), asc(timeline.id)];

/**
 * Machines and their timeline in the database, and the news about them. It
 * decides nothing.
 */
export class Records {
  /** Anything about a machine is different, also what is not kept. */
  /** Every guest page listens too, so there is no number that means a leak. */
  readonly news = new EventEmitter<{
    changed: [row: MachineRow];
  }>().setMaxListeners(0);
  readonly db: Db;
  private readonly events: EventBus;
  private readonly hosts: HostRegistry;
  private readonly users: Users;
  private readonly live = new Map<string, Live>();

  constructor({ db, events, hosts, users }: Parts) {
    this.db = db;
    this.events = events;
    this.hosts = hosts;
    this.users = users;
  }

  person(id: string | null): Person | null {
    const user = id === null ? undefined : this.users.find(id);
    return user ? { id: user.id, name: user.username } : null;
  }

  mark(kept: KeptMark | null): Mark | null {
    if (!kept) return null;
    const { byId, ...mark } = kept;
    return { ...mark, by: this.person(byId) };
  }

  findTest(id: string): TestRow | undefined {
    return this.db.select().from(tests).where(eq(tests.id, id)).get();
  }

  /** Who may get news about a test. */
  audience(testId: string): (to: Caller) => boolean {
    const test = this.findTest(testId);
    return (to) => test !== undefined && can(to, "see", test);
  }

  find(id: string): MachineRow | undefined {
    return this.db.select().from(machines).where(eq(machines.id, id)).get();
  }

  /**
   * A machine this caller may see, or change. One they can't see is not there
   * for them.
   */
  get(id: string, caller: Caller, action: "see" | "change"): MachineRow {
    const row = this.find(id);
    const test = row && this.findTest(row.testId);
    if (!row || !test || !can(caller, "see", test)) {
      throw new Problem("not_found", "There is no such machine");
    }
    if (!can(caller, action, test)) {
      throw new Problem("forbidden", "This machine belongs to someone else");
    }
    return row;
  }

  private select(where: SQL | undefined): MachineRow[] {
    return this.db
      .select()
      .from(machines)
      .where(where)
      .orderBy(asc(machines.number))
      .all();
  }

  /** Every machine that is open or waits, the oldest first. */
  open(): MachineRow[] {
    return this.select(isNull(machines.endedAt));
  }

  openOn(hostId: string): MachineRow[] {
    return this.select(
      and(isNull(machines.endedAt), eq(machines.hostId, hostId)),
    );
  }

  ofTest(testId: string): MachineRow[] {
    return this.select(eq(machines.testId, testId));
  }

  /** Writes a change and tells everyone about it. */
  update(row: MachineRow, change: Partial<MachineRow>): MachineRow {
    const now = this.db
      .update(machines)
      .set(change)
      .where(eq(machines.number, row.number))
      .returning()
      .get();
    // Its test was deleted in the meantime.
    if (!now) return { ...row, ...change };
    this.publish(now);
    return now;
  }

  liveOf(id: string): Live {
    return this.live.get(id) ?? nothing;
  }

  setLive(id: string, change: Partial<Live>): void {
    const row = this.find(id);
    if (!row) return void this.live.delete(id);
    this.live.set(id, { ...this.liveOf(id), ...change });
    this.publish(row);
  }

  setProgress(row: MachineRow, progress: NonNullable<Live["progress"]>): void {
    this.live.set(row.id, { ...this.liveOf(row.id), progress });
    this.events.publish(
      "machine.progress",
      { id: row.id, test: row.testId, progress },
      this.audience(row.testId),
    );
  }

  publish(row: MachineRow): void {
    this.events.publish(
      "machine.changed",
      this.view(row),
      this.audience(row.testId),
    );
    this.news.emit("changed", row);
    if (row.endedAt !== null && this.liveOf(row.id).viewers === 0) {
      this.live.delete(row.id);
    }
  }

  /** What the API says about a machine. */
  view(row: MachineRow): Machine {
    const host = row.hostId === null ? undefined : this.hosts.find(row.hostId);
    return {
      id: row.id,
      test: row.testId,
      system: row.system,
      size: { cpus: row.cpus, memoryMb: row.memoryMb },
      host: host ? { id: host.id, name: host.name } : null,
      state: row.state,
      lost: row.endedAt === null && host !== undefined && !host.settled,
      closeAsked: row.closeAsked,
      failure: row.failure,
      network: row.network,
      privateAccess: row.about?.privateAccess ?? [],
      createdAt: row.createdAt,
      closesAt: row.closesAt,
      endedAt: row.endedAt,
      ...this.liveOf(row.id),
      recording: row.endedAt === null && this.liveOf(row.id).recording,
      mark: this.mark(row.mark),
      app: row.about?.app ?? null,
      hostName: host?.name ?? row.about?.hostName ?? null,
      systemBuiltAt: row.about?.systemBuiltAt ?? null,
    };
  }

  /** Whether a state a host said is in the timeline. */
  knows(state: MachineState): boolean {
    const found = this.db
      .select({ state: timeline.state })
      .from(timeline)
      .where(
        and(
          eq(timeline.machineId, state.machine),
          eq(timeline.run, state.run),
          eq(timeline.hostAt, state.at),
        ),
      )
      .all();
    return found.some((entry) => entry.state?.state === state.state);
  }

  /** The states one run of a machine went through, the oldest first. */
  statesOf(machineId: string, run: number): MachineState[] {
    return this.db
      .select({ state: timeline.state })
      .from(timeline)
      .where(
        and(
          eq(timeline.machineId, machineId),
          eq(timeline.run, run),
          eq(timeline.what, "state"),
        ),
      )
      .orderBy(...byTime)
      .all()
      .flatMap(({ state }) => state ?? []);
  }

  /**
   * What an agent did that leaves no other entry. It looks often, so with `once`
   * the same text in a row is written one time.
   */
  agentNote(row: MachineRow, message: string, byId: string, once: boolean) {
    if (once) {
      const last = this.db
        .select()
        .from(timeline)
        .where(eq(timeline.machineId, row.id))
        .orderBy(desc(timeline.id))
        .limit(1)
        .get();
      const same =
        last?.what === "agent" &&
        last.message === message &&
        last.agent === actingAgent.getStore()?.name;
      if (same) return;
    }
    const at = new Date().toISOString();
    this.note(row, { what: "agent", at, endedAt: at, byId, message });
  }

  note(row: MachineRow, note: Note): void {
    const acting = actingAgent.getStore();
    const entry = this.db
      .insert(timeline)
      .values({
        ...note,
        machineId: row.id,
        run: row.run,
        ...(acting && note.byId === acting.userId && { agent: acting.name }),
      })
      .returning()
      .get();
    if (entry.agent !== null) acting?.noted.add(row.id);
    this.publishNotes(row, [entry]);
  }

  /** Sets the end of everything of one kind that has none yet. */
  endNotes(
    row: MachineRow,
    what: TimelineEntry["what"],
    endedAt: string,
    message?: string,
  ): void {
    this.publishNotes(
      row,
      this.db
        .update(timeline)
        .set({ endedAt, ...(message !== undefined && { message }) })
        .where(
          and(
            eq(timeline.machineId, row.id),
            eq(timeline.what, what),
            isNull(timeline.endedAt),
          ),
        )
        .returning()
        .all(),
    );
  }

  endOperation(row: MachineRow, { id, endedAt }: OperationRow): void {
    this.publishNotes(
      row,
      this.db
        .update(timeline)
        .set({ endedAt })
        .where(eq(timeline.operationId, id))
        .returning()
        .all(),
    );
  }

  private publishNotes(row: MachineRow, entries: TimelineRow[]) {
    for (const entry of entries) {
      this.events.publish(
        "timeline.changed",
        this.entryOf(entry, row.testId, this.findOperation(entry.operationId)),
        this.audience(row.testId),
      );
    }
  }

  private findOperation(id: string | null): OperationRow | null {
    if (id === null) return null;
    const found = this.db
      .select()
      .from(operations)
      .where(eq(operations.id, id))
      .get();
    return found ?? null;
  }

  operationNews(row: OperationRow): OperationNews {
    return {
      id: row.id,
      machine: row.machineId,
      run: row.run,
      kind: row.kind,
      subject: row.subject,
      state: row.state,
      startedAt: row.startedAt,
      endedAt: row.endedAt,
      by: this.person(row.byId),
      error: row.error,
    };
  }

  private entryOf(
    row: TimelineRow,
    test: string,
    operation: OperationRow | null,
  ): TimelineEntry {
    return {
      id: row.id,
      test,
      machine: row.machineId,
      run: row.run,
      what: row.what,
      at: row.at,
      endedAt: row.endedAt,
      message: row.message,
      by: this.person(row.byId),
      agent: row.agent,
      state: row.state,
      operation: operation && this.operationNews(operation),
    };
  }

  /** What happened in a test, oldest first. */
  timeline(testId: string, { limit, cursor }: z.output<typeof PageQuery>) {
    const [at = "", id = ""] = cursor?.split("/") ?? [];
    const after = cursor
      ? or(
          gt(timeline.at, at),
          and(eq(timeline.at, at), gt(timeline.id, Number(id))),
        )
      : undefined;
    const rows = this.db
      .select({ entry: timeline, operation: operations })
      .from(timeline)
      .innerJoin(machines, eq(machines.id, timeline.machineId))
      .leftJoin(operations, eq(operations.id, timeline.operationId))
      .where(and(eq(machines.testId, testId), after))
      .orderBy(...byTime)
      .limit(limit + 1)
      .all();
    const items = rows
      .slice(0, limit)
      .map(({ entry, operation }) => this.entryOf(entry, testId, operation));
    const last = items.at(-1);
    return {
      items,
      next: rows.length > limit && last ? `${last.at}/${last.id}` : null,
    };
  }
}
