import type { SystemOffer } from "@/types/tests";

export type Readiness =
  "ready" | "building" | "failed" | "not_built" | "no_host";

/** Whether a machine of this system can be opened now, and if not why. */
export function readiness({ available, hosts }: SystemOffer): Readiness {
  if (available) return "ready";
  const connected = hosts.filter((host) => host.connected && host.enabled);
  if (!connected.length) return "no_host";
  if (connected.some((host) => host.build)) return "building";
  if (connected.some((host) => host.state === "failed")) return "failed";
  return "not_built";
}
