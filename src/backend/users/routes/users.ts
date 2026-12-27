import { z } from "zod";
import {
  NewUser,
  OneTimeLink,
  Session,
  User,
  UserChange,
} from "../../../types/accounts.ts";
import { PageQuery, pageOf } from "../../../types/api.ts";
import { Id } from "../../../types/common.ts";
import { pageOfList } from "../../http/paging.ts";
import { sessionIdOf, userOf } from "../../auth/caller.ts";
import { defineRoute, type Route } from "../../http/route.ts";
import type { Services } from "../../services.ts";
import { toUser } from "../users.ts";

const ById = z.object({ id: Id });

export function userRoutes(services: Services): Route[] {
  const { audit, desk, gate, links, sessions, users } = services;
  const target = ({ id, username }: { id: string; username: string }) => ({
    type: "account",
    id,
    name: username,
  });
  return [
    defineRoute({
      method: "GET",
      path: "/api/v1/users",
      tag: "Accounts",
      summary: "Every account, by name",
      query: PageQuery,
      response: pageOf(User),
      handle: ({ query }) => pageOfList(users.list(), query),
    }),
    defineRoute({
      method: "POST",
      path: "/api/v1/users",
      tag: "Accounts",
      summary: "Adds an account with a password you pick",
      description: "With an invite people pick their own name and password.",
      body: NewUser,
      response: User,
      handle: ({ body, caller, client }) =>
        desk.addUser(body, { caller, client }),
    }),
    defineRoute({
      method: "GET",
      path: "/api/v1/users/:id",
      tag: "Accounts",
      summary: "One account",
      params: ById,
      response: User,
      handle: ({ params }) => toUser(users.get(params.id)),
    }),
    defineRoute({
      method: "PATCH",
      path: "/api/v1/users/:id",
      tag: "Accounts",
      summary: "Changes the name, email or role of an account, or disables it",
      description:
        "A disabled account is signed out and its API keys stop working. The only admin can't be disabled or get another role.",
      params: ById,
      body: UserChange,
      response: User,
      handle: ({ body, caller, client, params }) => {
        const user = users.change(params.id, body);
        if (body.disabled) {
          sessions.endAll(user.id);
          links.forget(user.id);
        }
        gate.lookAgain();
        audit.write(
          { caller, client },
          { action: "account.changed", target: target(user), details: body },
        );
        return user;
      },
    }),
    defineRoute({
      method: "DELETE",
      path: "/api/v1/users/:id",
      tag: "Accounts",
      summary: "Deletes an account with its sessions and API keys",
      description: "The only admin can't be deleted.",
      params: ById,
      handle: ({ caller, client, params }) => {
        const user = users.get(params.id);
        users.remove(user.id);
        gate.lookAgain();
        audit.write(
          { caller, client },
          { action: "account.deleted", target: target(user) },
        );
      },
    }),
    defineRoute({
      method: "POST",
      path: "/api/v1/users/:id/reset-link",
      tag: "Accounts",
      summary: "Makes a link to set a new password",
      description:
        "Give the link to the person yourself, Freshboot sends no mail. It works once, for one day, and replaces the one before it.",
      params: ById,
      response: OneTimeLink,
      handle: ({ caller, client, params }) => {
        const user = users.get(params.id);
        const link = links.reset(user.id, userOf(caller).id);
        audit.write(
          { caller, client },
          { action: "account.reset_link_created", target: target(user) },
        );
        return link;
      },
    }),
    defineRoute({
      method: "GET",
      path: "/api/v1/users/:id/sessions",
      tag: "Accounts",
      summary: "Where an account is signed in",
      params: ById,
      query: PageQuery,
      response: pageOf(Session),
      handle: ({ caller, params, query }) =>
        pageOfList(
          sessions.list(users.get(params.id).id, sessionIdOf(caller)),
          query,
        ),
    }),
    defineRoute({
      method: "DELETE",
      path: "/api/v1/users/:id/sessions",
      tag: "Accounts",
      summary: "Signs an account out everywhere",
      params: ById,
      handle: ({ caller, client, params }) => {
        const user = users.get(params.id);
        const ended = sessions.endAll(user.id);
        audit.write(
          { caller, client },
          {
            action: "session.ended",
            target: target(user),
            details: { sessions: ended },
          },
        );
      },
    }),
  ];
}
