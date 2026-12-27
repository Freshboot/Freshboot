import { z } from "zod";
import {
  MyChange,
  PasswordChange,
  Session,
  User,
} from "../../../types/accounts.ts";
import { PageQuery, pageOf } from "../../../types/api.ts";
import { Id } from "../../../types/common.ts";
import { Problem } from "../../http/errors.ts";
import { pageOfList } from "../../http/paging.ts";
import { defineRoute, type Route } from "../../http/route.ts";
import type { Services } from "../../services.ts";
import { sessionIdOf, userOf } from "../caller.ts";

export function myRoutes({ audit, desk, sessions, users }: Services): Route[] {
  return [
    defineRoute({
      method: "PATCH",
      path: "/api/v1/me",
      tag: "Your account",
      summary: "Changes your own account",
      body: MyChange,
      response: User,
      handle: ({ body, caller, client }) => {
        const { id, name } = userOf(caller);
        const user = users.change(id, body);
        audit.write(
          { caller, client },
          {
            action: "account.changed",
            target: { type: "account", id, name },
            details: body,
          },
        );
        return user;
      },
    }),
    defineRoute({
      method: "POST",
      path: "/api/v1/me/password",
      tag: "Your account",
      summary: "Sets a new password and ends all your other sessions",
      description:
        "With a wrong current password the code is wrong_password. API keys go on working.",
      body: PasswordChange,
      handle: async ({ body, caller, client }) => {
        const { id } = userOf(caller);
        await desk.changePassword(id, body, { caller, client });
        sessions.endAll(id, sessionIdOf(caller) ?? undefined);
      },
    }),
    defineRoute({
      method: "GET",
      path: "/api/v1/me/sessions",
      tag: "Your account",
      summary: "Where you are signed in",
      query: PageQuery,
      response: pageOf(Session),
      handle: ({ caller, query }) =>
        pageOfList(
          sessions.list(userOf(caller).id, sessionIdOf(caller)),
          query,
        ),
    }),
    defineRoute({
      method: "DELETE",
      path: "/api/v1/me/sessions/:id",
      tag: "Your account",
      summary: "Signs out one of your sessions",
      params: z.object({ id: Id }),
      handle: ({ caller, client, params }) => {
        const { id: userId, name } = userOf(caller);
        if (!sessions.end(userId, params.id)) {
          throw new Problem("not_found", "There is no such session");
        }
        audit.write(
          { caller, client },
          {
            action: "session.ended",
            target: { type: "session", id: params.id, name },
          },
        );
      },
    }),
  ];
}
