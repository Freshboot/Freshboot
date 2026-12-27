import { count, isNull, sql } from "drizzle-orm";
import { version } from "../config.ts";
import { hashToken, newToken, sameSecret } from "../crypto/tokens.ts";
import type { Db } from "../db/database.ts";
import type { HostRegistry } from "../hosts/registry.ts";
import type { Records } from "../machines/records.ts";
import { machines, type MachineRow } from "../machines/tables.ts";
import { metricsToken } from "./tables.ts";

interface Parts {
  db: Db;
  hosts: HostRegistry;
  records: Records;
}

const BUCKETS = [0.25, 0.5, 1, 2, 5, 10, 30, 60, 120];
const MB = 1024 ** 2;

type Labels = Record<string, string>;
type Sample = [labels: Labels, value: number, suffix?: string];

const quoted = (text: string) =>
  text.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n");

/** One metric in the text format of Prometheus. */
function write(
  name: string,
  type: "gauge" | "counter" | "histogram",
  help: string,
  samples: Sample[],
): string {
  const lines = samples.map(([labels, value, suffix = ""]) => {
    const list = Object.entries(labels)
      .map(([label, text]) => `${label}="${quoted(text)}"`)
      .join(",");
    return `${name}${suffix}${list && `{${list}}`} ${value}`;
  });
  return [`# HELP ${name} ${help}`, `# TYPE ${name} ${type}`, ...lines].join(
    "\n",
  );
}

/** Numbers for Prometheus. The counters begin at zero with every start. */
export class Metrics {
  private readonly parts: Parts;
  /** Seconds until a new machine was ready, by system. */
  private readonly starts = new Map<
    string,
    { buckets: number[]; sum: number; count: number }
  >();
  private readonly failures = new Map<string, number>();
  /** The last state that was counted, by machine. */
  private readonly seen = new Map<string, string>();

  constructor(parts: Parts) {
    this.parts = parts;
    parts.records.news.on("changed", (row) => this.look(row));
  }

  private look({ id, systemId, state, endedAt }: MachineRow) {
    if (state.state === "ready" && state.timing && this.isNew(id, state.at)) {
      const seconds = state.timing.totalMs / 1000;
      const start = this.starts.get(systemId) ?? {
        buckets: BUCKETS.map(() => 0),
        sum: 0,
        count: 0,
      };
      BUCKETS.forEach((most, at) => {
        if (seconds <= most) start.buckets[at] = (start.buckets[at] ?? 0) + 1;
      });
      start.sum += seconds;
      start.count += 1;
      this.starts.set(systemId, start);
    }
    if (state.state === "failed" && this.isNew(id, state.at)) {
      const key = JSON.stringify([systemId, state.step]);
      this.failures.set(key, (this.failures.get(key) ?? 0) + 1);
    }
    if (endedAt !== null) this.seen.delete(id);
  }

  private isNew(id: string, at: string): boolean {
    if (this.seen.get(id) === at) return false;
    this.seen.set(id, at);
    return true;
  }

  // Off and on.

  private row() {
    return this.parts.db.select().from(metricsToken).get();
  }

  state(): { on: boolean; since: string | null } {
    const row = this.row();
    return { on: row !== undefined, since: row?.createdAt ?? null };
  }

  /** Gives a new token. The one before stops working. */
  turnOn(): string {
    const token = `fbm_${newToken()}`;
    const values = {
      tokenHash: hashToken(token),
      createdAt: new Date().toISOString(),
    };
    this.parts.db
      .insert(metricsToken)
      .values({ one: 1, ...values })
      .onConflictDoUpdate({ target: metricsToken.one, set: values })
      .run();
    return token;
  }

  turnOff(): void {
    this.parts.db.delete(metricsToken).run();
  }

  isToken(token: string): boolean {
    const row = this.row();
    return row !== undefined && sameSecret(hashToken(token), row.tokenHash);
  }

  // The numbers.

  text(): string {
    const { db } = this.parts;
    const hosts = this.parts.hosts.list().map((host) => host.toJSON());
    const state = sql<string>`json_extract(${machines.state}, '$.state')`;
    const open = db
      .select({ system: machines.systemId, state, n: count() })
      .from(machines)
      .where(isNull(machines.endedAt))
      .groupBy(machines.systemId, state)
      .all();
    const perHost = (value: (host: (typeof hosts)[number]) => number | null) =>
      hosts.flatMap((host): Sample[] => {
        const number = value(host);
        return number === null ? [] : [[{ host: host.name }, number]];
      });
    // What a lost host said last is not true any more.
    const health = (host: (typeof hosts)[number]) =>
      host.state === "connected" ? host.health : null;
    return `${[
      write("freshboot_info", "gauge", "The version of the server", [
        [{ version }, 1],
      ]),
      write(
        "freshboot_machines",
        "gauge",
        "Machines that are not closed, by state and system",
        open.map(({ system, state, n }) => [{ system, state }, n]),
      ),
      write(
        "freshboot_machine_start_seconds",
        "histogram",
        "How long new machines took until they were ready",
        [...this.starts].flatMap(([system, { buckets, sum, count }]) => [
          ...BUCKETS.map((most, at): Sample => [
            { system, le: String(most) },
            buckets[at] ?? 0,
            "_bucket",
          ]),
          [{ system, le: "+Inf" }, count, "_bucket"],
          [{ system }, sum, "_sum"],
          [{ system }, count, "_count"],
        ]),
      ),
      write(
        "freshboot_machine_failures_total",
        "counter",
        "Machines that failed, by system and the step they failed at",
        [...this.failures].map(([key, n]) => {
          const [system = "", step = ""] = JSON.parse(key) as string[];
          return [{ system, step }, n];
        }),
      ),
      write(
        "freshboot_host_up",
        "gauge",
        "1 while a host is connected",
        perHost(({ state }) => Number(state === "connected")),
      ),
      write(
        "freshboot_host_memory_bytes",
        "gauge",
        "Memory of a host",
        perHost(({ facts }) => (facts ? facts.memoryMb * MB : null)),
      ),
      write(
        "freshboot_host_memory_free_bytes",
        "gauge",
        "Memory new machines may still use",
        perHost((host) => {
          const now = health(host);
          return now && now.memoryFreeMb * MB;
        }),
      ),
      write(
        "freshboot_host_disk_free_bytes",
        "gauge",
        "Free room on the disk of a host",
        perHost((host) => {
          const now = health(host);
          return now && now.diskFreeMb * MB;
        }),
      ),
    ].join("\n")}\n`;
  }
}
