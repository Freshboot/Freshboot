import { log } from "../log.ts";
import type { Settings } from "../settings/settings.ts";
import type { HostRegistry } from "./registry.ts";
import type { RemoteHost } from "./remote-host.ts";

const LOOK_MS = 10 * 60_000;
const DAY_MS = 24 * 60 * 60_000;
const OLD_MS = 30 * DAY_MS;
/** How long before its end an evaluation is made new. The host has the same. */
const RENEW_MS = 14 * DAY_MS;

/**
 * Updates systems that are a month old, when an admin turned that on. An
 * evaluation that ends soon is always made new, or it would stop working. A host
 * does one at a time, and one that failed is tried again a day later.
 */
export class SystemUpdates {
  private readonly hosts: HostRegistry;
  private readonly settings: Settings;
  private readonly timer: NodeJS.Timeout;
  /** When an update was last tried, by host and system. */
  private readonly tried = new Map<string, number>();

  constructor(hosts: HostRegistry, settings: Settings) {
    this.hosts = hosts;
    this.settings = settings;
    this.timer = setInterval(() => this.look(), LOOK_MS).unref();
  }

  private look() {
    const monthly = this.settings.get("systems.monthlyUpdates");
    for (const host of this.hosts.list()) {
      const { enabled, systems } = host.toJSON();
      if (!host.settled || !enabled) continue;
      if (systems.some(({ build }) => build)) continue;
      const age = (time: string) => Date.now() - Date.parse(host.ourTime(time));
      const old = systems.find(({ id, family, state, builtAt, expiresAt }) => {
        const tried = this.tried.get(`${host.id} ${id}`) ?? 0;
        if (state !== "ready" || Date.now() - tried <= DAY_MS) return false;
        return (
          (expiresAt !== undefined && age(expiresAt) > -RENEW_MS) ||
          (monthly &&
            // Google's images are pinned, so a phone has nothing to update.
            family !== "android" &&
            builtAt !== undefined &&
            age(builtAt) > OLD_MS)
        );
      });
      if (old) void this.update(host, old.id);
    }
  }

  private async update(host: RemoteHost, system: string) {
    this.tried.set(`${host.id} ${system}`, Date.now());
    try {
      const params = { system, accepted: [], refresh: true };
      await host.request("systems.build", params);
      log.info("updating a system", {
        host: host.id,
        system,
      });
    } catch (error) {
      log.warn("could not update a system", { host: host.id, system, error });
    }
  }

  close(): void {
    clearInterval(this.timer);
  }
}
