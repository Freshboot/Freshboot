import { z } from "zod";
import { Count, Id, Message, Time } from "./common.ts";

/**
 * How a machine's connection behaves. A missing value means no limit. Delay and
 * jitter are for the way there and back. Loss is for each direction.
 */
export const NetworkConditions = z.object({
  offline: z.boolean().optional(),
  delayMs: z.int().min(1).max(60_000).optional(),
  jitterMs: z.int().min(1).max(60_000).optional(),
  lossPercent: z.number().gt(0).max(100).optional(),
  downKbps: z.int().min(1).optional(),
  upKbps: z.int().min(1).optional(),
});
export type NetworkConditions = z.infer<typeof NetworkConditions>;

/** Ready made conditions. A long line has no jitter, it would only halve its speed. */
export const networkPresets = {
  offline: { offline: true },
  slow3g: { delayMs: 400, downKbps: 400, upKbps: 400 },
  "4g": { delayMs: 170, jitterMs: 20, downKbps: 9000, upKbps: 9000 },
  badWifi: {
    delayMs: 40,
    jitterMs: 60,
    lossPercent: 3,
    downKbps: 5000,
    upKbps: 2000,
  },
  satellite: { delayMs: 600, downKbps: 25_000, upKbps: 3000 },
} as const satisfies Record<string, NetworkConditions>;
export type NetworkPreset = keyof typeof networkPresets;

export const NetworkAllow = z.object({
  /** One address or a range like 10.0.0.0/24. */
  address: z.string().max(64),
  /** Empty means every port. */
  ports: z.array(z.int().min(1).max(65_535)).max(100),
});

/** A private address that machines may reach, for everyone or for one app. */
export const AllowEntry = NetworkAllow.extend({
  /** Missing means every machine. */
  app: Id.optional(),
});
export type AllowEntry = z.infer<typeof AllowEntry>;

/**
 * What a machine may reach. "internet" is public addresses only. Private
 * addresses need an entry in allow, and block always wins.
 */
export const NetworkPolicy = z.object({
  mode: z.enum(["internet", "off"]),
  allow: z.array(NetworkAllow).max(1000),
  /** Addresses of the Freshboot server, as the server knows them. */
  block: z.array(z.string().max(64)).max(1000),
  conditions: NetworkConditions,
});
export type NetworkPolicy = z.infer<typeof NetworkPolicy>;

/** One connection a machine made or tried. The content is never read. */
export const Connection = z.object({
  id: Count,
  at: Time,
  endedAt: Time.optional(),
  protocol: z.enum(["tcp", "udp", "icmp"]),
  address: z.string().max(64),
  port: z.int().min(0).max(65_535),
  /** From the DNS answer or the TLS server name. Missing when not known. */
  name: z.string().max(253).optional(),
  bytesUp: Count,
  bytesDown: Count,
  allowed: z.boolean(),
  /** Why it was blocked, or why an allowed one did not work. */
  reason: Message.optional(),
  /**
   * An idle copy of the system contacts this too. Missing when the system was
   * built without such a list.
   */
  system: z.boolean().optional(),
});
export type Connection = z.infer<typeof Connection>;

export const MachineConnection = Connection.extend({
  machine: Id,
  /** A wiped machine counts up. Ids start again with each one. */
  run: z.int().min(1),
});
export type MachineConnection = z.infer<typeof MachineConnection>;

/** Everything machines did at one name or address. */
export const Site = z.object({
  /** The name, or the address when the name is not known. */
  site: z.string(),
  named: z.boolean(),
  /** An idle copy of the system contacts it too. */
  system: z.boolean(),
  /** Connections that got through, and ones that were blocked. */
  allowed: Count,
  blocked: Count,
  bytesUp: Count,
  bytesDown: Count,
  first: Time,
  last: Time,
  /** The first few. */
  ports: z.array(z.int()),
  /** Why it was blocked, or why it did not work. */
  reason: z.string().nullable(),
  machines: z.array(Id),
});
export type Site = z.infer<typeof Site>;

export const Sites = z.object({
  /** The ones that were contacted last come first. */
  sites: z.array(Site),
  /** Connections that were not kept since there were too many. */
  dropped: Count,
  /** The system's own traffic can be told apart. */
  separated: z.boolean(),
});
export type Sites = z.infer<typeof Sites>;
