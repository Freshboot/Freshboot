/** Shapes of the HTTP API under /api/v1. */
import { z } from "zod";
import { User } from "./accounts.ts";
import { App, Build } from "./apps.ts";
import { Count, ErrorBody, Id, Time } from "./common.ts";
import { hostEvents, serverMethods } from "./host-protocol.ts";
import { Settings } from "./settings.ts";
import { System } from "./systems.ts";
import {
  KeptFile,
  Machine,
  OperationNews,
  SystemOffer,
  Test,
  TimelineEntry,
} from "./tests.ts";

/** Every answer that is not a 2xx looks like this. */
export const ApiError = z.object({ error: ErrorBody });

/** Lists come in pages. Pass `next` back as `cursor` for the one after. */
export const PageQuery = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
  cursor: z.string().max(500).optional(),
});

export function pageOf<T extends z.ZodType>(item: T) {
  return z.object({ items: z.array(item), next: z.string().nullable() });
}

export const Health = z.object({
  status: z.literal("ok"),
  version: z.string(),
});

/** What a host said about itself when it connected. */
export const HostFacts = serverMethods.hello.params.omit({
  protocol: true,
  oldest: true,
  time: true,
  unfinished: true,
});

/** The host in the same container as the server. */
export const BUILTIN_HOST = "builtin";

export const Host = z.object({
  id: Id,
  name: z.string(),
  /** "lost" means it was here before and the connection is gone. */
  state: z.enum(["never_connected", "connected", "lost"]),
  /** Since when it is in this state. */
  since: Time.nullable(),
  /** False when it takes no new machines. */
  enabled: z.boolean(),
  /** The most machines it runs at once. Null means as many as fit. */
  maxMachines: z.int().nullable(),
  protocol: Count.nullable(),
  /**
   * The versions of the host and the server differ. Null when they fit or
   * nobody knows. Until a needed update the host gets no machines.
   */
  update: z
    .object({
      /** The side that is too old. */
      of: z.enum(["host", "server"]),
      needed: z.boolean(),
      /** What to run on an old host. Null when the server is the old one. */
      command: z.string().nullable(),
    })
    .nullable(),
  /** Null for the host of this server. */
  joinedAt: Time.nullable(),
  /** The address it joined from. */
  joinedFrom: z.string().nullable(),
  facts: HostFacts.nullable(),
  health: hostEvents["host.health"].nullable(),
  systems: z.array(System),
});
export type Host = z.infer<typeof Host>;

const HostName = z.string().trim().min(1).max(100);

export const HostChange = z.strictObject({
  name: HostName.optional(),
  enabled: z.boolean().optional(),
  maxMachines: z.int().min(1).max(1000).nullable().optional(),
});
export type HostChange = z.infer<typeof HostChange>;

export const NewHostJoin = z.strictObject({
  name: HostName,
  /**
   * Where the host reaches this server. Missing means the public address in the
   * settings, or the one you use now.
   */
  server: z
    .string()
    .max(300)
    .regex(
      /^https?:\/\/[A-Za-z0-9._:[\]-]+\/?$/,
      "Use an address like https://freshboot.example.com",
    )
    .optional(),
  /**
   * Needed for an http address. Whoever is on the way can then read everything
   * and take over the host.
   */
  allowHttp: z.boolean().default(false),
});

/** A host that may join and did not yet. */
export const HostJoin = z.object({
  /** The id the host will have. */
  id: Id,
  name: z.string(),
  server: z.string(),
  createdAt: Time,
  expiresAt: Time,
});
export type HostJoin = z.infer<typeof HostJoin>;

/** The only answer that has the code. */
export const NewHostJoinResult = HostJoin.extend({
  /** Works once. */
  code: z.string(),
  /**
   * - none: a plain http address
   * - trusted: every computer trusts it
   * - pinned: it is not trusted, so the host only takes the one with this
   *   fingerprint
   * - unknown: the server did not reach itself at this address
   */
  certificate: z.enum(["none", "trusted", "pinned", "unknown"]),
  /** SHA-256 of a pinned certificate. */
  fingerprint: z.string().nullable(),
  /** Starts the host, to paste on the other server. */
  command: z.string(),
  /** The same as a compose file. */
  compose: z.string(),
});
export type NewHostJoinResult = z.infer<typeof NewHostJoinResult>;

/**
 * Everything GET /api/v1/events can send, by event name. What belongs to a test
 * only goes to people who may see the test.
 */
export const serverEvents = {
  /** For admins. */
  "host.changed": Host,
  /** For admins. */
  "host.removed": z.object({ id: Id }),
  "system.changed": SystemOffer,
  /** No host has it any more. */
  "system.removed": z.object({ id: SystemOffer.shape.id }),
  /** The test itself. Its machines come with machine.changed. */
  "test.changed": Test.omit({ machines: true }),
  /** Also when somebody may not see it any more. */
  "test.deleted": z.object({ id: Id }),
  "machine.changed": Machine,
  /** At most 4 a second for a machine. */
  "machine.progress": Machine.pick({ id: true, test: true, progress: true }),
  "operation.changed": OperationNews,
  "timeline.changed": TimelineEntry,
  /** A machine has new or changed connections to get. At most once a second. */
  "connections.changed": z.object({ test: Id, machine: Id }),
  /** A machine left a file behind and it is on the server now. */
  "artifact.added": KeptFile,
  /** For admins and the person themselves. */
  "user.changed": User,
  /** For admins. */
  "user.deleted": z.object({ id: Id }),
  /** For admins. */
  "settings.changed": Settings,
  "app.changed": App,
  /** Also when somebody may not see it any more. */
  "app.deleted": z.object({ id: Id }),
  /** At most twice a second while it downloads. */
  "build.changed": Build,
  "build.deleted": z.object({ id: Id, app: Id }),
  /** For the owner of the app they are about. */
  "notices.changed": z.object({}),
} as const;
export type ServerEvent = keyof typeof serverEvents;
export type ServerEventData<E extends ServerEvent> = z.infer<
  (typeof serverEvents)[E]
>;
