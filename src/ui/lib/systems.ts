import { live } from "@/data/live";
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

export type SystemHost = SystemOffer["hosts"][number];

/** With one host nobody has to know its name. */
export const useManyHosts = () =>
  live.use(({ systems }) => {
    const ids = systems?.flatMap(({ hosts }) => hosts.map(({ id }) => id));
    return new Set(ids).size > 1;
  });

export const gigabytes = (mb: number) => Math.round(mb / 1024);

/** The hosts that can start building it now. */
export const buildHosts = ({ hosts }: SystemOffer) =>
  hosts.filter((host) => host.connected && !host.build);

/** Whole days until a time, 0 when it is over. */
export const daysLeft = (time: string) =>
  Math.max(0, Math.ceil((Date.parse(time) - Date.now()) / 86_400_000));
