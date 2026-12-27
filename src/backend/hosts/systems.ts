import type { SystemOffer } from "../../types/tests.ts";
import type { EventBus } from "../events/bus.ts";
import { Problem } from "../http/errors.ts";
import type { HostRegistry } from "./registry.ts";

/** One list of the systems of all hosts. */
export class Systems {
  private readonly hosts: HostRegistry;
  private readonly events: EventBus;
  /** As JSON, to see what is different. */
  private last = new Map<string, string>();

  constructor(hosts: HostRegistry, events: EventBus) {
    this.hosts = hosts;
    this.events = events;
    this.last = this.snapshot();
    hosts.news.on("changed", () => this.compare());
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
