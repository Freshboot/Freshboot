/** Shapes of the page about the server itself. */
import { z } from "zod";
import { Count, Time } from "./common.ts";

export const diskKinds = [
  "database",
  "apps",
  "results",
  "uploads",
  "systems",
] as const;

export const ServerInfo = z.object({
  version: z.string(),
  startedAt: Time,
  /** Of the disk with the data folder. */
  disk: z.object({ freeBytes: Count, totalBytes: Count }),
  /** Systems are those of the host in the same container. */
  uses: z.array(z.object({ kind: z.enum(diskKinds), bytes: Count })),
});
export type ServerInfo = z.infer<typeof ServerInfo>;

export const Metrics = z.object({
  on: z.boolean(),
  /** When the token was made. */
  since: Time.nullable(),
});
export const MetricsToken = Metrics.extend({
  /** Shown only in this answer. */
  token: z.string(),
});

/** The command line tool for one system and processor. */
export const Download = z.object({
  /** The name of the file. Get it from /downloads/<id>. */
  id: z.string(),
  os: z.enum(["linux", "darwin", "windows"]),
  arch: z.enum(["amd64", "arm64"]),
  size: z.int(),
  sha256: z.string(),
});
export type Download = z.infer<typeof Download>;
