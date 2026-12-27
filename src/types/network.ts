import { z } from "zod";
import { Count, Message, Time } from "./common.ts";

/** How a machine's connection behaves. A missing value means no limit. */
export const NetworkConditions = z.object({
  offline: z.boolean().optional(),
  delayMs: z.int().min(1).max(60_000).optional(),
  jitterMs: z.int().min(1).max(60_000).optional(),
  lossPercent: z.number().gt(0).max(100).optional(),
  downKbps: z.int().min(1).optional(),
  upKbps: z.int().min(1).optional(),
});
export type NetworkConditions = z.infer<typeof NetworkConditions>;

export const NetworkAllow = z.object({
  /** One address or a range like 10.0.0.0/24. */
  address: z.string().max(64),
  /** Empty means every port. */
  ports: z.array(z.int().min(1).max(65_535)).max(100),
});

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
  /** Why it was blocked. */
  reason: Message.optional(),
});
export type Connection = z.infer<typeof Connection>;
