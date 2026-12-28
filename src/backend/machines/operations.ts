import { EventEmitter } from "node:events";
import { and, asc, eq } from "drizzle-orm";
import type {
  HostMethod,
  HostParams,
  HostResult,
} from "../../types/host-protocol.ts";
import type {
  Operation,
  OperationKind,
  OperationResult,
  OperationState,
} from "../../types/tests.ts";
import { newId } from "../crypto/tokens.ts";
import type { EventBus } from "../events/bus.ts";
import type { HostRegistry } from "../hosts/registry.ts";
import type { RemoteHost } from "../hosts/remote-host.ts";
import { Problem } from "../http/errors.ts";
import { log } from "../log.ts";
import type { Artifacts } from "../results/artifacts.ts";
import type { Machines } from "./machines.ts";
import type { Records } from "./records.ts";
import { operations, type MachineRow, type OperationRow } from "./tables.ts";

/** Running at once on one machine. */
const MAX_RUNNING = 20;

const methods = {
  install: "machine.install",
  launch: "machine.launch",
  uninstall: "machine.uninstall",
  command: "machine.exec",
  put_file: "machine.put_file",
  screenshot: "machine.screenshot",
  logs: "machine.logs",
  changes: "machine.changes",
} as const satisfies Record<OperationKind, HostMethod>;
type MethodOf<K extends OperationKind> = (typeof methods)[K];

function stateOf(code: string): OperationState {
  switch (code) {
    case "timed_out":
    case "cancelled":
      return code;
    case "not_supported":
    case "unknown_method":
      return "not_supported";
    case "host_lost":
      return "unknown";
    default:
      return "failed";
  }
}

interface Parts {
  records: Records;
  machines: Machines;
  hosts: HostRegistry;
  events: EventBus;
  artifacts: Artifacts;
}

/**
 * What people do with a machine and what became of it. The id of an operation
 * is also the id of the request to the host, so it survives a restart of the
 * server.
 */
export class Operations {
  readonly news = new EventEmitter<{ ended: [row: OperationRow] }>();
  private readonly parts: Parts;
  /** Called when an operation is over. */
  private readonly ended = new Map<string, Set<() => void>>();
  /** Operations of the last moments of the server go on without it. */
  private closed = false;

  constructor(parts: Parts) {
    this.parts = parts;
    const running = parts.records.db
      .select()
      .from(operations)
      .where(eq(operations.state, "running"))
      .all();
    for (const row of running) this.resume(row);
  }

  private resume(row: OperationRow) {
    const { records, hosts } = this.parts;
    const hostId = records.find(row.machineId)?.hostId;
    const host = hostId == null ? undefined : hosts.find(hostId);
    if (!host) {
      const problem = new Problem("host_lost", "Its host is gone");
      return this.end(row, { problem });
    }
    const left = Math.max(1, Date.parse(row.giveUpAt) - Date.now());
    void this.follow(row, host, host.resume(row.id, methods[row.kind], left));
  }

  /** Starts something on a machine that is ready. */
  start<K extends OperationKind>(
    row: MachineRow,
    {
      kind,
      subject,
      byId,
      params,
      timeoutMs,
      after,
    }: {
      kind: K;
      subject: string;
      /** Null when the account of who asked is gone. */
      byId: string | null;
      params: Omit<HostParams<MethodOf<K>>, "machine">;
      timeoutMs: number;
      /** Called when it is over in any way. */
      after?: () => void;
    },
  ): Operation {
    const { records, machines } = this.parts;
    let host: RemoteHost;
    try {
      host = machines.usable(row);
      if (this.countRunning(row.id) >= MAX_RUNNING) {
        throw new Problem("conflict", "Too much is going on on this machine");
      }
    } catch (error) {
      after?.();
      throw error;
    }
    machines.used(row.id);
    const startedAt = new Date();
    const operation = records.db
      .insert(operations)
      .values({
        id: newId("s"),
        machineId: row.id,
        run: row.run,
        kind,
        subject: subject.slice(0, 500),
        state: "running",
        byId,
        startedAt: startedAt.toISOString(),
        giveUpAt: new Date(startedAt.getTime() + timeoutMs).toISOString(),
      })
      .returning()
      .get();
    records.note(row, {
      what: "operation",
      at: operation.startedAt,
      byId,
      operationId: operation.id,
    });
    this.publish(row, operation);
    const answer = host.request(
      methods[kind],
      { ...params, machine: row.id } as HostParams<MethodOf<K>>,
      { id: operation.id, timeoutMs },
    );
    void this.follow(operation, host, answer).finally(after);
    return this.view(operation);
  }

  private countRunning(machineId: string): number {
    return this.parts.records.db
      .select({ state: operations.state })
      .from(operations)
      .where(eq(operations.machineId, machineId))
      .all()
      .filter(({ state }) => state === "running").length;
  }

  private async follow(
    row: OperationRow,
    host: RemoteHost,
    answer: Promise<HostResult<MethodOf<OperationKind>>>,
  ) {
    try {
      const result = await answer;
      // A picture or a log only counts when the file is here.
      const kept =
        "artifact" in result
          ? await this.parts.artifacts.fetch(host, result.artifact)
          : result;
      this.end(row, { result: kept });
    } catch (error) {
      if (!(error instanceof Problem)) {
        log.error("an operation went wrong", { operation: row.id, error });
      }
      const problem =
        error instanceof Problem
          ? error
          : new Problem("internal", "Something went wrong on the server");
      this.end(row, { problem });
    }
  }

  private end(
    { id }: OperationRow,
    how: { result: OperationResult<OperationKind> } | { problem: Problem },
  ) {
    if (this.closed) return;
    const { records } = this.parts;
    const change =
      "result" in how
        ? { state: "done" as const, result: how.result }
        : { state: stateOf(how.problem.code), error: how.problem.body };
    const row = records.db
      .update(operations)
      .set({ ...change, endedAt: new Date().toISOString() })
      .where(eq(operations.id, id))
      .returning()
      .get();
    // Without a row its test was deleted.
    const machine = row && records.find(row.machineId);
    if (machine) {
      records.endOperation(machine, row);
      this.publish(machine, row);
    }
    for (const tell of this.ended.get(id) ?? []) tell();
    this.ended.delete(id);
    if (row) this.news.emit("ended", row);
  }

  private publish(machine: MachineRow, row: OperationRow) {
    const { records, events } = this.parts;
    events.publish(
      "operation.changed",
      records.operationNews(row),
      records.audience(machine.testId),
    );
  }

  private view(row: OperationRow): Operation {
    const news = this.parts.records.operationNews(row);
    return { ...news, result: row.result } as Operation;
  }

  /** Those of one run of a machine, the oldest first. */
  of(machineId: string, run: number): OperationRow[] {
    return this.parts.records.db
      .select()
      .from(operations)
      .where(and(eq(operations.machineId, machineId), eq(operations.run, run)))
      .orderBy(asc(operations.startedAt))
      .all();
  }

  find(id: string): OperationRow | undefined {
    return this.parts.records.db
      .select()
      .from(operations)
      .where(eq(operations.id, id))
      .get();
  }

  /** Gives an operation once it is over, or as it is after some time. */
  async wait(id: string, seconds: number): Promise<Operation> {
    const { promise, resolve } = Promise.withResolvers<void>();
    const get = () => {
      const row = this.find(id);
      if (!row) throw new Problem("not_found", "There is no such operation");
      return row;
    };
    if (get().state === "running" && seconds > 0) {
      const waiting = this.ended.get(id) ?? new Set();
      this.ended.set(id, waiting.add(resolve));
      const timer = setTimeout(resolve, seconds * 1000);
      await promise;
      clearTimeout(timer);
      waiting.delete(resolve);
    }
    return this.view(get());
  }

  /** Leaves what runs to the next start of the server. */
  close(): void {
    this.closed = true;
    for (const waiting of this.ended.values()) {
      for (const tell of waiting) tell();
    }
  }
}
