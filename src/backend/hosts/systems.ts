import { EventEmitter } from "node:events";
import type { SystemOffer } from "../../types/tests.ts";
import type { EventBus } from "../events/bus.ts";
import { Problem } from "../http/errors.ts";
import type { HostRegistry } from "./registry.ts";

/** One list of the systems of all hosts. */
export class Systems {
  /** A build on a host ended well. */
  readonly news = new EventEmitter<{
    built: [system: { id: string; name: string }, host: string];
  }>();
  /** When each system of each host was built, and if it is being built. */
  private readonly builds = new Map<
    string,
    { building: boolean; builtAt: string | undefined }
  >();
  private readonly hosts: HostRegistry;
  private readonly events: EventBus;
  /** As JSON, to see what is different. */
  private last = new Map<string, string>();

  constructor(hosts: HostRegistry, events: EventBus) {
    this.hosts = hosts;
    this.events = events;
    this.last = this.snapshot();
    this.watchBuilds();
    hosts.news.on("changed", () => {
      this.watchBuilds();
      this.compare();
    });
  }

  /** In the order the first host lists them. */
  list(): SystemOffer[] {
    const offers = new Map<string, SystemOffer>();
    for (const host of this.hosts.list()) {
      const { enabled, name, systems } = host.toJSON();
      const { settled: connected } = host;
      for (const system of systems) {
        const { id, state, build, error, builtAt, diskMb } = system;
        const { expiresAt, source } = system;
        const usable = connected && enabled && state === "ready";
        const offer = offers.get(id) ?? {
          ...system,
          available: false,
          hosts: [],
        };
        // A host that can open it knows best which sizes there are.
        if (usable && !offer.available) offer.sizes = system.sizes;
        offer.available ||= usable;
        offer.hosts.push({
          id: host.id,
          name,
          connected,
          enabled,
          state,
          build,
          error,
          builtAt,
          expiresAt,
          source,
          diskMb,
        });
        offers.set(id, offer);
      }
    }
    return [...offers.values()];
  }

  get(id: string): SystemOffer {
    const offer = this.list().find((one) => one.id === id);
    if (!offer) throw new Problem("not_found", "There is no such system");
    return offer;
  }

  private watchBuilds() {
    for (const host of this.hosts.list()) {
      const { name, systems } = host.toJSON();
      for (const { id, name: system, state, build, builtAt } of systems) {
        const key = `${host.id} ${id}`;
        const before = this.builds.get(key);
        this.builds.set(key, { building: build !== undefined, builtAt });
        const done = before?.building && !build && state === "ready";
        // A build that failed leaves the one that was there.
        if (done && builtAt !== before.builtAt) {
          this.news.emit("built", { id, name: system }, name);
        }
      }
    }
  }

  private snapshot() {
    return new Map(
      this.list().map((offer) => [offer.id, JSON.stringify(offer)]),
    );
  }

  private compare() {
    const now = this.snapshot();
    for (const [id, offer] of now) {
      if (this.last.get(id) === offer) continue;
      this.events.publish("system.changed", JSON.parse(offer) as SystemOffer);
    }
    for (const id of this.last.keys()) {
      if (!now.has(id)) this.events.publish("system.removed", { id });
    }
    this.last = now;
  }
}
