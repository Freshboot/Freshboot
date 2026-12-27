import { z } from "zod";
import { PageQuery, pageOf } from "../../../types/api.ts";
import { Id } from "../../../types/common.ts";
import { SystemId, SystemLog } from "../../../types/systems.ts";
import { SystemOffer } from "../../../types/tests.ts";
import type { AuditAction } from "../../../types/audit.ts";
import type { Actor } from "../../audit/audit.ts";
import { userOf } from "../../auth/caller.ts";
import { Problem } from "../../http/errors.ts";
import { pageOfList } from "../../http/paging.ts";
import { defineRoute, type Route } from "../../http/route.ts";
import type { Services } from "../../services.ts";
import type { RemoteHost } from "../remote-host.ts";

const onHost = z.object({ id: Id, system: SystemId });

export function systemRoutes({ audit, hosts, systems }: Services): Route[] {
  const find = ({ id, system: wanted }: z.infer<typeof onHost>) => {
    const host = hosts.get(id);
    const system = host.toJSON().systems.find((one) => one.id === wanted);
    if (!system) {
      throw new Problem("not_found", "This host does not know this system");
    }
    return { host, system };
  };
  const write = (
    actor: Actor,
    action: AuditAction,
    host: RemoteHost,
    { id, name }: { id: string; name: string },
    details: object = {},
  ) =>
    audit.write(actor, {
      action,
      target: { type: "system", id, name },
      details: { host: host.name, ...details },
    });

  return [
    defineRoute({
      method: "GET",
      path: "/api/v1/systems",
      tag: "Systems",
      summary: "Every system and which hosts have it",
      query: PageQuery,
      response: pageOf(SystemOffer),
      handle: ({ query }) => pageOfList(systems.list(), query),
    }),
    defineRoute({
      method: "GET",
      path: "/api/v1/systems/:id",
      tag: "Systems",
      summary: "One system",
      params: z.object({ id: SystemId }),
      response: SystemOffer,
      handle: ({ params }) => systems.get(params.id),
    }),
    defineRoute({
      method: "POST",
      path: "/api/v1/hosts/:id/systems/:system/build",
      tag: "Systems",
      summary: "Starts to build a system on a host",
      description:
        "It answers when the build has started. Follow it in the system. A system that is there keeps working until the new one is done.",
      params: onHost,
      body: z.object({
        /** Licenses of the system you read and accept. */
        accepted: z.array(Id).max(10).default([]),
        /**
         * Only update the packages of the system that is there. This is faster
         * than a new build and needs no license again.
         */
        refresh: z.boolean().default(false),
      }),
      handle: async ({ params, body, caller, client }) => {
        const { accepted, refresh } = body;
        const { host, system } = find(params);
        const by = userOf(caller).name;
        const at = new Date().toISOString();
        await host.request("systems.build", {
          system: system.id,
          accepted: accepted.map((license) => ({ license, by, at })),
          refresh,
        });
        const action = refresh
          ? "system.update_started"
          : "system.build_started";
        write({ caller, client }, action, host, system, { accepted });
      },
    }),
    defineRoute({
      method: "GET",
      path: "/api/v1/hosts/:id/systems/:system/log",
      tag: "Systems",
      summary: "The log of the last build",
      description:
        'It comes in parts. Ask again from "next" until nothing new comes.',
      params: onHost,
      query: z.object({ from: z.coerce.number().int().min(0).default(0) }),
      response: SystemLog,
      handle: ({ params, query: { from } }) => {
        const { host, system } = find(params);
        return host.request("systems.log", { system: system.id, from });
      },
    }),
    defineRoute({
      method: "POST",
      path: "/api/v1/hosts/:id/systems/:system/cancel",
      tag: "Systems",
      summary: "Stops a build",
      params: onHost,
      handle: async ({ params, caller, client }) => {
        const { host, system } = find(params);
        await host.request("systems.cancel", { system: system.id });
        write({ caller, client }, "system.build_cancelled", host, system);
      },
    }),
    defineRoute({
      method: "DELETE",
      path: "/api/v1/hosts/:id/systems/:system",
      tag: "Systems",
      summary: "Deletes a system from a host",
      params: onHost,
      handle: async ({ params, caller, client }) => {
        const { host, system } = find(params);
        await host.request("systems.delete", { system: system.id });
        write({ caller, client }, "system.deleted", host, system);
      },
    }),
  ];
}
