import { Health } from "../../../types/api.ts";
import { version } from "../../config.ts";
import { defineRoute } from "../route.ts";

export const healthRoute = defineRoute({
  method: "GET",
  path: "/api/v1/health",
  tag: "Server",
  summary: "Says that the server is up",
  response: Health,
  handle: () => ({ status: "ok" as const, version }),
});
