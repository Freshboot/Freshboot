import { toolLoginRoutes } from "../auth/routes/tool-logins.ts";
import { z } from "zod";
import { appRoutes } from "../apps/routes/apps.ts";
import { auditRoutes } from "../audit/routes/audit.ts";
import { authRoutes } from "../auth/routes/auth.ts";
import { keyRoutes } from "../auth/routes/keys.ts";
import { myRoutes } from "../auth/routes/me.ts";
import { eventRoutes } from "../events/routes/events.ts";
import { followRoutes } from "../follow/routes/follow.ts";
import { mcpRoute } from "../mcp/route.ts";
import { fileRoutes } from "../files/routes/files.ts";
import { hostRoutes } from "../hosts/routes/hosts.ts";
import { joinRoutes } from "../hosts/routes/joins.ts";
import { systemRoutes } from "../hosts/routes/systems.ts";
import { buildScreenSockets } from "../hosts/build-screen.ts";
import { hostSockets } from "../hosts/sockets.ts";
import { actionRoutes } from "../machines/routes/actions.ts";
import { machineRoutes } from "../machines/routes/machines.ts";
import { testRoutes } from "../machines/routes/tests.ts";
import { screenSockets } from "../machines/sockets.ts";
import { artifactRoutes } from "../results/routes/artifacts.ts";
import { changeRoutes } from "../results/routes/changes.ts";
import { resultRoutes } from "../results/routes/results.ts";
import type { Services } from "../services.ts";
import { guestRoutes } from "../share/routes/guests.ts";
import { shareRoutes } from "../share/routes/shares.ts";
import { serverInfoRoutes } from "../server-info/routes/server-info.ts";
import { ssoRoutes } from "../sso/routes/sso.ts";
import { settingsRoutes } from "../settings/routes/settings.ts";
import { inviteRoutes } from "../users/routes/invites.ts";
import { userRoutes } from "../users/routes/users.ts";
import type { Rules } from "./authz.ts";
import { describeApi } from "./openapi.ts";
import { defineRoute, type Route } from "./route.ts";
import { healthRoute } from "./routes/health.ts";
import type { SocketRoute } from "./sockets.ts";

/** Every HTTP route. Each area adds its own list. */
export function allRoutes(services: Services, rules: Rules): Route[] {
  const routes: Route[] = [
    healthRoute,
    ...authRoutes(services),
    ...myRoutes(services),
    ...ssoRoutes(services),
    ...keyRoutes(services),
    ...toolLoginRoutes(services),
    ...userRoutes(services),
    ...inviteRoutes(services),
    ...settingsRoutes(services),
    ...auditRoutes(services),
    ...serverInfoRoutes(services),
    ...eventRoutes(services),
    ...hostRoutes(services),
    ...joinRoutes(services),
    ...systemRoutes(services),
    ...testRoutes(services),
    ...machineRoutes(services),
    ...actionRoutes(services),
    ...fileRoutes(services),
    ...appRoutes(services),
    ...followRoutes(services),
    ...artifactRoutes(services),
    ...changeRoutes(services),
    ...resultRoutes(services),
    ...shareRoutes(services),
    ...guestRoutes(services),
  ];
  // Its tools call the other routes.
  routes.push(mcpRoute(services, rules, routes));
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
  return [
    ...hostSockets(services),
    ...screenSockets(services),
    ...buildScreenSockets(services),
  ];
}
