import { z } from "zod";
import { eventRoutes } from "../events/routes/events.ts";
import { hostRoutes } from "../hosts/routes/hosts.ts";
import { hostSockets } from "../hosts/sockets.ts";
import type { Services } from "../services.ts";
import type { Rules } from "./authz.ts";
import { describeApi } from "./openapi.ts";
import { defineRoute, type Route } from "./route.ts";
import { healthRoute } from "./routes/health.ts";
import type { SocketRoute } from "./sockets.ts";

/** Every HTTP route. Each area adds its own list. */
export function allRoutes(services: Services, rules: Rules): Route[] {
  const routes: Route[] = [
    healthRoute,
    ...eventRoutes(services),
    ...hostRoutes(services),
  ];
  let description: ReturnType<typeof describeApi> | undefined;
  routes.push(
    defineRoute({
      method: "GET",
      path: "/api/v1/openapi.json",
      tag: "Server",
      summary: "This description of the API",
      response: z.record(z.string(), z.unknown()),
      handle: () => (description ??= describeApi(routes, rules)),
    }),
  );
  return routes;
}

/** Every WebSocket. */
export function allSockets(services: Services): SocketRoute[] {
  return [...hostSockets(services)];
}
