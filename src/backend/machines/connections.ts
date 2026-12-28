import { and, count, eq, gt, inArray, max, sql } from "drizzle-orm";
import type { HostEventData } from "../../types/host-protocol.ts";
import type {
  Connection,
  MachineConnection,
  Site,
  Sites,
} from "../../types/network.ts";
import { atomic } from "../db/database.ts";
import type { EventBus } from "../events/bus.ts";
import type { HostRegistry } from "../hosts/registry.ts";
import type { RemoteHost } from "../hosts/remote-host.ts";
import type { Records } from "./records.ts";
import { connections, machines, type MachineRow } from "./tables.ts";

/** More than this of one machine are only counted. */
export const MAX_CONNECTIONS = 20_000;
/** A host can send what is left of a machine this long after it closed. */
const LATE_MS = 10 * 60_000;
const NEWS_MS = 1000;
const MAX_PORTS = 10;

interface Parts {
  records: Records;
  hosts: HostRegistry;
  events: EventBus;
}

/** What machines connected to, as their hosts say. */
export class Connections {
  private readonly records: Records;
  private readonly events: EventBus;
  /** Machines that had news lately, and if there is more to tell. */
  private readonly told = new Map<
    string,
    { more: boolean; timer: NodeJS.Timeout }
  >();

  constructor({ records, hosts, events }: Parts) {
    this.records = records;
    this.events = events;
    hosts.news.on("machine.connections", (host, news) => this.take(host, news));
  }

  private take(
    host: RemoteHost,
    { machine, run, connections: list }: HostEventData<"machine.connections">,
  ): void {
    const row = this.records.find(machine);
    if (row?.hostId !== host.id || run > row.run) return;
    if (row.endedAt && Date.now() - Date.parse(row.endedAt) > LATE_MS) return;
    this.keep(
      row,
      run,
      list.map((entry) => ({
        ...entry,
        at: host.ourTime(entry.at),
        endedAt: entry.endedAt && host.ourTime(entry.endedAt),
      })),
    );
    this.tell(row);
  }

  private keep(row: MachineRow, run: number, list: Connection[]): void {
    const { db } = this.records;
    atomic(db, () => {
      const ofMachine = eq(connections.machineId, row.id);
      let seq =
        db
          .select({ seq: max(connections.seq) })
          .from(connections)
          .where(ofMachine)
          .get()?.seq ?? 0;
      let kept =
        db.select({ rows: count() }).from(connections).where(ofMachine).get()
          ?.rows ?? 0;
      let dropped = 0;
      for (const entry of list) {
        const found = db
          .select({ id: connections.id })
          .from(connections)
          .where(
            and(
              ofMachine,
              eq(connections.run, run),
              eq(connections.id, entry.id),
            ),
          )
          .get();
        if (!found) {
          // An update of one that was dropped counts again, which is rare.
          if (kept >= MAX_CONNECTIONS) {
            dropped++;
            continue;
          }
          kept++;
        }
        const values = {
          seq: ++seq,
          at: entry.at,
          endedAt: entry.endedAt ?? null,
          protocol: entry.protocol,
          address: entry.address,
          port: entry.port,
          name: entry.name?.toLowerCase() || null,
          bytesUp: entry.bytesUp,
          bytesDown: entry.bytesDown,
          allowed: entry.allowed,
          reason: entry.reason ?? null,
          system: entry.system ?? null,
        };
        db.insert(connections)
          .values({ machineId: row.id, run, id: entry.id, ...values })
          .onConflictDoUpdate({
            target: [connections.machineId, connections.run, connections.id],
            set: values,
          })
          .run();
      }
      if (dropped > 0) {
        db.update(machines)
          .set({
            droppedConnections: sql`${machines.droppedConnections} + ${dropped}`,
          })
          .where(eq(machines.id, row.id))
          .run();
      }
    });
  }

  /** At most once a second for a machine, and the last news always. */
  private tell(row: MachineRow): void {
    const lately = this.told.get(row.id);
    if (lately) return void (lately.more = true);
    this.events.publish(
      "connections.changed",
      { test: row.testId, machine: row.id },
      this.records.audience(row.testId),
    );
    const timer = setTimeout(() => {
      const { more } = this.told.get(row.id) ?? {};
      this.told.delete(row.id);
      if (more) this.tell(row);
    }, NEWS_MS).unref();
    this.told.set(row.id, { more: false, timer });
  }

  close(): void {
    for (const { timer } of this.told.values()) clearTimeout(timer);
    this.told.clear();
  }

  /** What one machine did since `after`, in the order it changed. */
  list(row: MachineRow, after = 0) {
    const found = this.records.db
      .select()
      .from(connections)
      .where(and(eq(connections.machineId, row.id), gt(connections.seq, after)))
      .orderBy(connections.seq)
      .all();
    return {
      connections: found.map(
        ({ machineId, seq: _, ...entry }): MachineConnection => ({
          machine: machineId,
          run: entry.run,
          id: entry.id,
          at: entry.at,
          endedAt: entry.endedAt ?? undefined,
          protocol: entry.protocol,
          address: entry.address,
          port: entry.port,
          name: entry.name ?? undefined,
          bytesUp: entry.bytesUp,
          bytesDown: entry.bytesDown,
          allowed: entry.allowed,
          reason: entry.reason ?? undefined,
          system: entry.system ?? undefined,
        }),
      ),
      next: found.at(-1)?.seq ?? after,
      dropped: row.droppedConnections,
    };
  }

  /** The connections of these machines, grouped by name. */
  sites(rows: MachineRow[]): Sites {
    const dropped = rows.reduce((sum, row) => sum + row.droppedConnections, 0);
    const ids = rows.map(({ id }) => id);
    if (ids.length === 0) return { sites: [], dropped, separated: false };
    const c = connections;
    const found = this.records.db
      .select({
        site: sql<string>`coalesce(${c.name}, ${c.address})`,
        named: sql<number>`${c.name} is not null`,
        system: sql<number>`min(coalesce(${c.system}, 0))`,
        listed: sql<number>`count(${c.system})`,
        allowed: sql<number>`sum(${c.allowed})`,
        blocked: sql<number>`sum(1 - ${c.allowed})`,
        bytesUp: sql<number>`sum(${c.bytesUp})`,
        bytesDown: sql<number>`sum(${c.bytesDown})`,
        first: sql<string>`min(${c.at})`,
        last: sql<string>`max(coalesce(${c.endedAt}, ${c.at}))`,
        ports: sql<string>`group_concat(distinct ${c.port})`,
        whyBlocked: sql<
          string | null
        >`max(case when ${c.allowed} = 0 then ${c.reason} end)`,
        why: sql<string | null>`max(${c.reason})`,
        machines: sql<string>`group_concat(distinct ${c.machineId})`,
      })
      .from(c)
      .where(inArray(c.machineId, ids))
      .groupBy(sql`1`, sql`2`)
      .orderBy(sql`max(coalesce(${c.endedAt}, ${c.at})) desc`, sql`1`)
      .all();
    return {
      sites: found.map(({ listed: _, whyBlocked, why, ...group }): Site => ({
        ...group,
        named: group.named === 1,
        system: group.system === 1,
        ports: group.ports
          .split(",")
          .map(Number)
          .sort((a, b) => a - b)
          .slice(0, MAX_PORTS),
        reason: whyBlocked ?? why,
        machines: group.machines.split(","),
      })),
      dropped,
      separated: found.some(({ listed }) => listed > 0),
    };
  }
}
