import { z } from "zod";
import { Host, HostChange, PageQuery, pageOf } from "../../../types/api.ts";
import { Id } from "../../../types/common.ts";
import { pageOfList } from "../../http/paging.ts";
import { defineRoute, type Route } from "../../http/route.ts";
import type { Services } from "../../services.ts";

const params = z.object({ id: Id });

export function hostRoutes(services: Services): Route[] {
  const { audit, gate, hosts, machines } = services;
  return [
    defineRoute({
      method: "GET",
      path: "/api/v1/hosts",
      tag: "Hosts",
      summary: "Every host and what it can run",
      query: PageQuery,
      response: pageOf(Host),
      handle: ({ query }) =>
        pageOfList(
          hosts.list().map((host) => host.toJSON()),
          query,
        ),
    }),
    defineRoute({
      method: "GET",
      path: "/api/v1/hosts/:id",
      tag: "Hosts",
      summary: "One host",
      params,
      response: Host,
      handle: ({ params }) => hosts.get(params.id).toJSON(),
    }),
    defineRoute({
      method: "PATCH",
      path: "/api/v1/hosts/:id",
      tag: "Hosts",
      summary: "Renames a host, turns it off or limits its machines",
      description:
        "A host that is turned off gets no new machines. The ones that are open stay.",
      params,
      body: HostChange,
      response: Host,
      handle: ({ params, body, caller, client }) => {
        const host = hosts.change(params.id, body);
        const { id, name } = host;
        audit.write(
          { caller, client },
          {
            action: "host.changed",
            target: { type: "host", id, name },
            details: body,
          },
        );
        return host.toJSON();
      },
    }),
    defineRoute({
      method: "DELETE",
      path: "/api/v1/hosts/:id",
      example: { query: { close: "true" } },
      tag: "Hosts",
      summary: "Removes a host, its key stops working at once",
      description:
        "A host that is connected and still has open machines is only removed with close, which closes them.",
      params,
      query: z.object({ close: z.stringbool().default(false) }),
      handle: ({ params, query, caller, client }) => {
        const host = hosts.get(params.id);
        hosts.assertRemovable(host);
        machines.leaveHost(host, query.close);
        hosts.remove(host.id);
        gate.lookAgain();
        const { id, name } = host;
        audit.write(
          { caller, client },
          { action: "host.removed", target: { type: "host", id, name } },
        );
      },
    }),
  ];
}
