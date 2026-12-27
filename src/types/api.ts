/** Shapes of the HTTP API under /api/v1. */
import { z } from "zod";
import { User } from "./accounts.ts";
import { Count, ErrorBody, Id, Time } from "./common.ts";
import { hostEvents, serverMethods } from "./host-protocol.ts";
import { Settings } from "./settings.ts";
import { System } from "./systems.ts";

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
  time: true,
  unfinished: true,
});

export const Host = z.object({
  id: Id,
  name: z.string(),
  /** "lost" means it was here before and the connection is gone. */
  state: z.enum(["never_connected", "connected", "lost"]),
  /** Since when it is in this state. */
  since: Time.nullable(),
  protocol: Count.nullable(),
  facts: HostFacts.nullable(),
  health: hostEvents["host.health"].nullable(),
  systems: z.array(System),
});
export type Host = z.infer<typeof Host>;

/** Everything GET /api/v1/events can send, by event name. */
export const serverEvents = {
  "host.changed": Host,
  /** For admins and the person themselves. */
  "user.changed": User,
  /** For admins. */
  "user.deleted": z.object({ id: Id }),
  /** For admins. */
  "settings.changed": Settings,
} as const;
export type ServerEvent = keyof typeof serverEvents;
export type ServerEventData<E extends ServerEvent> = z.infer<
  (typeof serverEvents)[E]
>;
