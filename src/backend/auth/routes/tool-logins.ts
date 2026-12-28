import { z } from "zod";
import {
  NewToolLogin,
  ToolKey,
  ToolLoginAnswer,
  ToolLoginRequest,
  ToolLoginStarted,
} from "../../../types/accounts.ts";
import { defineRoute, type Route } from "../../http/route.ts";
import type { Services } from "../../services.ts";
import { userOf } from "../caller.ts";

const tag = "Signing in a tool";
const params = z.object({ code: z.string().max(20) });
const DAY_MS = 24 * 60 * 60_000;

export function toolLoginRoutes(services: Services): Route[] {
  const { audit, keys, toolLogins } = services;
  return [
    defineRoute({
      method: "POST",
      path: "/api/v1/auth/tool-logins",
      tag,
      summary: "Asks to sign in a tool",
      description:
        "Show the code, send the person to /approve?code=… on this server, then ask for the key with the secret.",
      body: NewToolLogin,
      response: ToolLoginStarted,
      handle: ({ body, client }) => toolLogins.start(body, client.address),
    }),
    defineRoute({
      method: "POST",
      path: "/api/v1/auth/tool-key",
      tag,
      summary: "Gets the key once somebody approved",
      description:
        'Ask every intervalSeconds while the state is "waiting". The key is only given once.',
      body: z.object({ secret: z.string().min(1).max(100) }),
      response: ToolKey,
      handle: ({ body }) => toolLogins.collect(body.secret),
    }),
    defineRoute({
      method: "GET",
      path: "/api/v1/auth/tool-logins/:code",
      tag,
      summary: "What a tool asks for",
      params,
      response: ToolLoginRequest,
      handle: ({ params, caller }) =>
        toolLogins.look(params.code, userOf(caller).role),
    }),
    defineRoute({
      method: "POST",
      path: "/api/v1/auth/tool-logins/:code",
      tag,
      summary: "Approves or turns down a tool",
      description:
        "Approving makes an API key of yours, which only the tool gets.",
      params,
      body: ToolLoginAnswer,
      handle: ({ params, body, caller, client }) => {
        const user = userOf(caller);
        const { computer, role } = toolLogins.look(params.code, user.role);
        if (!body.approve) return toolLogins.answer(params.code, null);
        toolLogins.answer(params.code, () => {
          const { key, secret } = keys.create(user, {
            name: `freshboot on ${computer}`,
            role,
            expiresAt:
              body.days === null
                ? null
                : new Date(Date.now() + body.days * DAY_MS).toISOString(),
            addresses: [],
          });
          const { id, name, expiresAt, addresses } = key;
          audit.write(
            { caller, client },
            {
              action: "key.created",
              target: { type: "key", id, name },
              details: { role, expiresAt, addresses },
            },
          );
          return secret;
        });
      },
    }),
  ];
}
