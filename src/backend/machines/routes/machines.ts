import { z } from "zod";
import {
  MachineConnection,
  NetworkConditions,
  Sites,
} from "../../../types/network.ts";
import { Count, Id } from "../../../types/common.ts";
import { Machine } from "../../../types/tests.ts";
import type { AuditAction } from "../../../types/audit.ts";
import type { Actor } from "../../audit/audit.ts";
import { userOf } from "../../auth/caller.ts";
import { Problem } from "../../http/errors.ts";
import { defineRoute, type Route } from "../../http/route.ts";
import type { Services } from "../../services.ts";
import type { MachineRow } from "../tables.ts";
import { limitsFor } from "../../auth/limits.ts";

const params = z.object({ id: Id });
const tag = "Machines";

export function machineRoutes(services: Services): Route[] {
  const { audit, connections, machines, records, settings } = services;
  const write = (
    actor: Actor,
    action: AuditAction,
    { id, system }: MachineRow,
    details: Record<string, unknown> = {},
  ) =>
    audit.write(actor, {
      action,
      target: { type: "machine", id, name: system.name },
      details,
    });
  return [
    defineRoute({
      method: "GET",
      path: "/api/v1/machines/:id",
      tag,
      summary: "One machine",
      params,
      response: Machine,
      handle: ({ params, caller }) =>
        records.view(records.get(params.id, caller, "see")),
    }),
    defineRoute({
      method: "POST",
      path: "/api/v1/machines/:id/wipe",
      tag,
      summary: "Throws away everything on a machine and starts it clean",
      params,
      response: Machine,
      handle: async ({ params, caller, client }) => {
        const row = records.get(params.id, caller, "change");
        const after = await machines.wipe(row, userOf(caller).id);
        write({ caller, client }, "machine.wiped", row);
        return records.view(after);
      },
    }),
    defineRoute({
      method: "POST",
      path: "/api/v1/machines/:id/close",
      tag,
      summary: "Closes a machine, its results stay",
      description:
        "It answers when the host was asked. A machine on a lost host closes when the host is back.",
      params,
      response: Machine,
      handle: ({ params, caller, client }) => {
        const row = records.get(params.id, caller, "change");
        const after = machines.close(row, userOf(caller).id);
        write({ caller, client }, "machine.closed", row);
        return records.view(after);
      },
    }),
    defineRoute({
      method: "POST",
      path: "/api/v1/machines/:id/extend",
      tag,
      summary: "Keeps a machine open for this long from now on",
      params,
      body: z.object({
        /** Missing means the longest time the server allows. */
        seconds: z.int().min(60).max(31_536_000).optional(),
      }),
      response: Machine,
      handle: async ({ params, body, caller, client }) => {
        const row = records.get(params.id, caller, "change");
        const longest =
          limitsFor(userOf(caller).role, settings).maxMinutes * 60;
        const { seconds = longest } = body;
        if (seconds > longest) {
          throw new Problem(
            "bad_request",
            `A machine can stay open for ${longest} more seconds at most`,
          );
        }
        const after = await machines.extend(row, seconds, userOf(caller).id);
        write({ caller, client }, "machine.extended", row, { seconds });
        return records.view(after);
      },
    }),
    defineRoute({
      method: "GET",
      path: "/api/v1/machines/:id/sites",
      tag,
      summary: "What a machine connected to, grouped by name",
      description:
        "Content is never read. A name is missing when the machine hid it, like with encrypted DNS.",
      params,
      response: Sites,
      handle: ({ params, caller }) =>
        connections.sites([records.get(params.id, caller, "see")]),
    }),
    defineRoute({
      method: "GET",
      path: "/api/v1/machines/:id/connections",
      tag,
      summary: "Every connection a machine made or tried",
      params,
      query: z.object({
        /** The `next` of the last answer, to get only what changed since. */
        after: z.coerce.number().int().min(0).optional(),
      }),
      response: z.object({
        connections: z.array(MachineConnection),
        next: Count,
        /** Not kept since there were too many. */
        dropped: Count,
      }),
      handle: ({ params, query, caller }) =>
        connections.list(records.get(params.id, caller, "see"), query.after),
    }),
    defineRoute({
      method: "PUT",
      path: "/api/v1/machines/:id/network",
      tag,
      summary: "Turns the network of a machine off or makes it slow",
      params,
      body: z.object({
        mode: Machine.shape.network.shape.mode.optional(),
        conditions: NetworkConditions.optional(),
      }),
      response: Machine,
      handle: async ({ params, body, caller, client }) => {
        const row = records.get(params.id, caller, "change");
        const after = await machines.setNetwork(
          row,
          {
            mode: body.mode ?? row.network.mode,
            conditions: body.conditions ?? row.network.conditions,
          },
          userOf(caller).id,
        );
        write(
          { caller, client },
          "machine.network_changed",
          row,
          after.network,
        );
        return records.view(after);
      },
    }),
  ];
}
