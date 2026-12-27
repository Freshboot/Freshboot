import { z } from "zod";
import { Host, PageQuery, pageOf } from "../../../types/api.ts";
import { Id } from "../../../types/common.ts";
import { pageOfList } from "../../http/paging.ts";
import { defineRoute, type Route } from "../../http/route.ts";
import type { Services } from "../../services.ts";

export function hostRoutes({ hosts }: Services): Route[] {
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
      params: z.object({ id: Id }),
      response: Host,
      handle: ({ params }) => hosts.get(params.id).toJSON(),
    }),
  ];
}
