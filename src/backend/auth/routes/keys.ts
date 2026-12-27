import { z } from "zod";
import { ApiKey, CreatedApiKey, NewApiKey } from "../../../types/accounts.ts";
import { PageQuery, pageOf } from "../../../types/api.ts";
import { Id } from "../../../types/common.ts";
import { Problem } from "../../http/errors.ts";
import { pageOfList } from "../../http/paging.ts";
import { defineRoute, type Route } from "../../http/route.ts";
import type { Services } from "../../services.ts";
import { userOf } from "../caller.ts";
import { can } from "../permissions.ts";

export function keyRoutes({ audit, keys }: Services): Route[] {
  return [
    defineRoute({
      method: "GET",
      path: "/api/v1/keys",
      tag: "API keys",
      summary: "Your API keys, without the keys themselves",
      query: PageQuery.extend({ user: Id.optional() }),
      response: pageOf(ApiKey),
      handle: ({ caller, query }) => {
        const { id } = userOf(caller);
        const user = query.user ?? id;
        if (user !== id && !can(caller, "admin")) {
          throw new Problem("forbidden", "These are not your keys");
        }
        return pageOfList(keys.list(user), query);
      },
    }),
    defineRoute({
      method: "POST",
      path: "/api/v1/keys",
      tag: "API keys",
      summary: "Makes an API key",
      description:
        "Send it as Authorization: Bearer fbk_… The key is only in this answer and can't be shown again.",
      body: NewApiKey,
      response: CreatedApiKey,
      handle: ({ body, caller, client }) => {
        const created = keys.create(userOf(caller), body);
        const { id, name, role, expiresAt, addresses } = created.key;
        audit.write(
          { caller, client },
          {
            action: "key.created",
            target: { type: "key", id, name },
            details: { role, expiresAt, addresses },
          },
        );
        return created;
      },
    }),
    defineRoute({
      method: "DELETE",
      path: "/api/v1/keys/:id",
      tag: "API keys",
      summary: "Deletes an API key. It stops working at once",
      params: z.object({ id: Id }),
      handle: ({ caller, client, params }) => {
        const everyone = can(caller, "admin");
        const { id, name, userId } = keys.remove(
          params.id,
          everyone ? undefined : userOf(caller).id,
        );
        audit.write(
          { caller, client },
          {
            action: "key.deleted",
            target: { type: "key", id, name },
            details: { owner: userId },
          },
        );
      },
    }),
  ];
}
