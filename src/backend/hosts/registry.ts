import { EventEmitter } from "node:events";
import type { WebSocket } from "ws";
import type {
  Hello,
  HostEvent,
  HostEventData,
} from "../../types/host-protocol.ts";
import type { EventBus } from "../events/bus.ts";
import { Problem } from "../http/errors.ts";
import { log } from "../log.ts";
import { RemoteHost } from "./remote-host.ts";

/** The host in the same container as the server. */
export const BUILTIN_HOST = "builtin";

type HostNews = {
  [E in HostEvent]: [host: RemoteHost, data: HostEventData<E>];
} & { connected: [host: RemoteHost] };

/** Every host this server knows. */
export class HostRegistry {
  /** What hosts send, checked, plus "connected" after each hello. */
  readonly news = new EventEmitter<HostNews>();
  private readonly hosts = new Map<string, RemoteHost>();
  private readonly events: EventBus;

  constructor(events: EventBus) {
    this.events = events;
    this.add(BUILTIN_HOST, "This server");
  }

  add(id: string, name: string): RemoteHost {
    const host = new RemoteHost(id, name, {
      changed: (changed) =>
        this.events.publish("host.changed", changed.toJSON()),
      event: (from, event, data) => {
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

  /** All hosts, sorted by id. */
  list(): RemoteHost[] {
    return [...this.hosts.values()].sort((a, b) => (a.id < b.id ? -1 : 1));
  }

  get(id: string): RemoteHost {
    const host = this.hosts.get(id);
    if (!host) throw new Problem("not_found", "There is no such host");
    return host;
  }

  connect(
    host: RemoteHost,
    socket: WebSocket,
    hello: Hello,
    protocol: number,
  ): void {
    host.attach(socket, hello, protocol);
    host.refresh().catch((error: unknown) => {
      log.warn("could not load the systems of a host", {
        host: host.id,
        error,
      });
    });
    this.news.emit("connected", host);
  }

  close(): void {
    for (const host of this.hosts.values()) host.close();
  }
}
