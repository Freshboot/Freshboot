import { createMcpHandler } from "@modelcontextprotocol/server";
import type { Rules } from "../http/authz.ts";
import { Problem } from "../http/errors.ts";
import { defineRoute, type Route } from "../http/route.ts";
import { log } from "../log.ts";
import type { Services } from "../services.ts";
import { apiFor } from "./api.ts";
import { Memory } from "./memory.ts";
import { agentServer } from "./server.ts";

/** Tools that open machines or fill the disk, held to a lower limit. */
const HEAVY = new Set(["open_test", "put_file"]);

/** `freshboot mcp` says so in this header, it can reach local files. */
const BRIDGE_HEADER = "x-freshboot-bridge";

const quiet = () => {};

export function mcpRoute(
  services: Services,
  rules: Rules,
  routes: Route[],
): Route {
  const memory = new Memory();
  services.records.news.on("changed", ({ id, endedAt }) => {
    if (endedAt !== null) memory.forget(id);
  });
  return defineRoute({
    method: "POST",
    path: "/mcp",
    tag: "AI agents",
    summary: "The Model Context Protocol, for AI agents",
    description:
      "Streamable HTTP, without sessions. Sign in with an API key as a bearer token. The tools do what the key may do.",
    raw: "application/json",
    heavyIf: (body) => {
      const call = body as { method?: unknown; params?: { name?: unknown } };
      return (
        call?.method === "tools/call" && HEAVY.has(String(call.params?.name))
      );
    },
    handle: async ({ caller, client, req, res }) => {
      // A browser session must not reach it, its person is not an agent.
      if (caller.kind !== "user" || caller.via.type !== "key") {
        throw new Problem("unauthorized", "Use an API key");
      }
      const keyId = caller.via.id;
      const name =
        services.keys.list(caller.id).find((key) => key.id === keyId)?.name ??
        "API key";
      const handler = createMcpHandler(
        () =>
          agentServer({
            services,
            api: apiFor(routes, rules, caller, client),
            caller,
            client,
            keyId,
            name,
            memory,
            bridge: req.headers[BRIDGE_HEADER] === "1",
          }),
        {
          onerror: (error) =>
            log.info("a call of an agent was turned down", { error }),
          logger: { debug: quiet, warn: quiet },
        },
      );
      const headers = new Headers();
      for (const [header, value] of Object.entries(req.headers)) {
        if (header !== "authorization" && header !== "cookie" && value) {
          headers.set(header, String(value));
        }
      }
      const gone = new AbortController();
      res.on("close", () => gone.abort());
      const answer = await handler.fetch(
        new Request("http://localhost/mcp", {
          method: "POST",
          headers,
          body: JSON.stringify(req.body ?? null),
          signal: gone.signal,
        }),
        { parsedBody: req.body },
      );
      res.status(answer.status);
      answer.headers.forEach((value, header) => res.set(header, value));
      for await (const part of answer.body ?? []) res.write(part);
      res.end();
      await handler.close();
    },
  });
}
