import { EventEmitter } from "node:events";
import { eq } from "drizzle-orm";
import type { WebSocket } from "ws";
import { BUILTIN_HOST, type HostChange } from "../../types/api.ts";
import type {
  Hello,
  HostEvent,
  HostEventData,
} from "../../types/host-protocol.ts";
import { can } from "../auth/permissions.ts";
import type { Config } from "../config.ts";
import type { Db } from "../db/database.ts";
import type { EventBus } from "../events/bus.ts";
import { Problem } from "../http/errors.ts";
import { log } from "../log.ts";
import { RemoteHost } from "./remote-host.ts";
import { hosts, type HostRow } from "./tables.ts";

/** The host in the same container as the server. */
export { BUILTIN_HOST };

type HostNews = {
  [E in HostEvent]: [host: RemoteHost, data: HostEventData<E>];
} & {
  /** Anything about a host is different, also that it is gone. */
  changed: [host: RemoteHost];
  /** The server knows what runs there. It comes after every hello. */
  settled: [host: RemoteHost];
  lost: [host: RemoteHost];
};

type Settler = (host: RemoteHost) => Promise<void>;

/** Every host this server knows. */
export class HostRegistry {
  /** What hosts send, checked, and what becomes of their connections. */
  readonly news = new EventEmitter<HostNews>();
  private readonly db: Db;
  private readonly events: EventBus;
  private readonly hosts = new Map<string, RemoteHost>();
  private readonly image: string;
  private readonly settlers: Settler[] = [];

  /** `builtinHost` false means this server runs no machines itself. */
  constructor(
    db: Db,
    events: EventBus,
    { builtinHost: builtin, image }: Pick<Config, "builtinHost" | "image">,
  ) {
    this.db = db;
    this.events = events;
    this.image = image;
    if (builtin) this.addBuiltin();
    for (const { id } of db.select({ id: hosts.id }).from(hosts).all()) {
      if (builtin || id !== BUILTIN_HOST) this.load(id);
    }
  }

  private addBuiltin() {
    this.db
      .insert(hosts)
      .values({
        id: BUILTIN_HOST,
        name: "This server",
        enabled: true,
        createdAt: new Date().toISOString(),
        systems: [],
      })
      .onConflictDoNothing()
      .run();
  }

  private load(id: string): RemoteHost {
    const row = this.db.select().from(hosts).where(eq(hosts.id, id)).get();
    if (!row) throw new Error(`the host ${id} is not in the database`);
    const host = new RemoteHost(row, {
      image: this.image,
      changed: () => this.changed(host),
      lost: () => {
        this.save(host);
        this.news.emit("lost", host);
      },
      event: (from, event, data) => {
        if (event === "systems.changed") {
          // A system that is being built sends a lot of these.
          const { system } = data as HostEventData<"systems.changed">;
          if (!system.build) this.save(host);
        }
        const emit = this.news.emit.bind(this.news) as (
          name: string,
          ...values: unknown[]
        ) => void;
        emit(event, from, data);
      },
    });
    this.hosts.set(id, host);
    return host;
  }

  private changed(host: RemoteHost) {
    this.events.publish("host.changed", host.toJSON(), (to) =>
      can(to, "admin"),
    );
    this.news.emit("changed", host);
  }

  /** Keeps what a host said for the time it is not connected. */
  private save(host: RemoteHost) {
    const { facts, health, systems } = host.toJSON();
    this.db
      .update(hosts)
      .set({ facts, health, systems, lastSeenAt: new Date().toISOString() })
      .where(eq(hosts.id, host.id))
      .run();
  }

  /** Adds a host that showed a join code. Only HostJoins calls it. */
  add(
    values: Pick<HostRow, "id" | "name" | "publicKey" | "joinedFrom">,
  ): RemoteHost {
    const now = new Date().toISOString();
    this.db
      .insert(hosts)
      .values({
        ...values,
        enabled: true,
        createdAt: now,
        joinedAt: now,
        systems: [],
      })
      .run();
    const host = this.load(values.id);
    this.changed(host);
    return host;
  }

  change(id: string, change: HostChange): RemoteHost {
    const host = this.get(id);
    if (Object.keys(change).length > 0) {
      this.db.update(hosts).set(change).where(eq(hosts.id, id)).run();
      host.choose(change);
    }
    return host;
  }

  /** Forgets a host. Its key stops working. */
  remove(id: string): void {
    const host = this.get(id);
    this.assertRemovable(host);
    host.close();
    this.hosts.delete(id);
    this.db.delete(hosts).where(eq(hosts.id, id)).run();
    this.events.publish("host.removed", { id }, (to) => can(to, "admin"));
    this.news.emit("changed", host);
  }

  assertRemovable({ id }: RemoteHost): void {
    if (id === BUILTIN_HOST) {
      throw new Problem(
        "conflict",
        "The host of this server can't be removed. You can turn it off",
      );
    }
  }

  /** All hosts, sorted by id. */
  list(): RemoteHost[] {
    return [...this.hosts.values()].sort((a, b) => (a.id < b.id ? -1 : 1));
  }

  find(id: string): RemoteHost | undefined {
    return this.hosts.get(id);
  }

  get(id: string): RemoteHost {
    const host = this.find(id);
    if (!host) throw new Problem("not_found", "There is no such host");
    return host;
  }

  /** What a host signs with. The built in one has none. */
  publicKeyOf(id: string): string | null {
    const row = this.db
      .select({ publicKey: hosts.publicKey })
      .from(hosts)
      .where(eq(hosts.id, id))
      .get();
    return row?.publicKey ?? null;
  }

  /**
   * Adds something that has to compare what it knows with a host that just
   * connected, before the host is used for new machines.
   */
  onSettle(settler: Settler): void {
    this.settlers.push(settler);
  }

  connect(
    host: RemoteHost,
    socket: WebSocket,
    hello: Hello,
    protocol: number,
    address: string,
  ): void {
    host.attach(socket, hello, protocol, address);
    this.save(host);
    let over = false;
    socket.on("close", () => (over = true));
    // Nothing works between them, so it is only shown until the update.
    if (host.toJSON().update?.needed) return;
    const settle = async () => {
      await host.refresh();
      this.save(host);
      for (const settler of this.settlers) await settler(host);
      if (over) return;
      host.settled = true;
      this.changed(host);
      this.news.emit("settled", host);
    };
    settle().catch((error: unknown) => {
      if (over) return;
      log.warn("could not find out what a host has", { host: host.id, error });
      // It dials again, and then this is tried once more.
      socket.close(1011, "The lists did not arrive");
    });
  }

  close(): void {
    for (const host of this.hosts.values()) {
      if (host.connected) this.save(host);
      host.close();
    }
  }
}
