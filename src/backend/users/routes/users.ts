import { z } from "zod";
import {
  NewUser,
  OneTimeLink,
  Session,
  User,
  UserChange,
  UserThings,
} from "../../../types/accounts.ts";
import { PageQuery, pageOf } from "../../../types/api.ts";
import { Id } from "../../../types/common.ts";
import { pageOfList } from "../../http/paging.ts";
import { sessionIdOf, userOf } from "../../auth/caller.ts";
import { defineRoute, type Route } from "../../http/route.ts";
import type { Services } from "../../services.ts";
import { SsoAccount } from "../../../types/sso.ts";
import { settleThings, thingsOf } from "../leaving.ts";
import { toUser } from "../users.ts";

const ById = z.object({ id: Id });

export function userRoutes(services: Services): Route[] {
  const { audit, desk, gate, links, queue, secondSteps, sessions, sso, users } =
    services;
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
        const losesAdmin =
          body.disabled || (body.role !== undefined && body.role !== "admin");
        if (losesAdmin && users.get(params.id).role === "admin") {
          sso.assertWayIn({ user: params.id });
        }
        const user = users.change(params.id, body);
        if (body.disabled) {
          sessions.endAll(user.id);
          links.forget(user.id);
        }
        gate.lookAgain();
        // A role has its own number of machines.
        queue.look();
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
      description:
        "The only admin can't be deleted. Its links end. Apps and tests stay without an owner, go to another account, or are deleted too.",
      params: ById,
      query: z.object({
        things: z.enum(["keep", "give", "delete"]).default("keep"),
        /** The account that gets them. */
        to: Id.optional(),
      }),
      handle: ({ caller, client, params, query }) => {
        const user = users.get(params.id);
        if (user.role === "admin") sso.assertWayIn({ user: user.id });
        users.assertRemovable(user.id);
        const had = thingsOf(services, user.id);
        const { things, to } = query;
        settleThings(
          services,
          user.id,
          { things, ...(to !== undefined && { to }) },
          userOf(caller),
        );
        users.remove(user.id);
        gate.lookAgain();
        audit.write(
          { caller, client },
          {
            action: "account.deleted",
            target: target(user),
            details: { things, ...(things === "give" && { to }), ...had },
          },
        );
      },
    }),
    defineRoute({
      method: "GET",
      path: "/api/v1/users/:id/things",
      tag: "Accounts",
      summary: "How many apps and tests an account has",
      params: ById,
      response: UserThings,
      handle: ({ params }) => thingsOf(services, users.get(params.id).id),
    }),
    defineRoute({
      method: "DELETE",
      path: "/api/v1/users/:id/second-step",
      tag: "Accounts",
      summary: "Turns off two step codes for somebody who lost them",
      description:
        "Be sure who asks for this. When the role needs codes, they are set up at the next sign in.",
      params: ById,
      response: User,
      handle: ({ caller, client, params }) =>
        secondSteps.reset(params.id, { caller, client }),
    }),
    defineRoute({
      method: "GET",
      path: "/api/v1/users/:id/sso",
      tag: "Accounts",
      summary: "The accounts at providers that belong to an account",
      params: ById,
      response: pageOf(SsoAccount),
      handle: ({ params }) => ({
        items: sso.accountsOf(users.get(params.id).id),
        next: null,
      }),
    }),
    defineRoute({
      method: "DELETE",
      path: "/api/v1/users/:id/sso/:provider",
      tag: "Accounts",
      summary: "Takes an account at a provider away from an account",
      params: ById.extend({ provider: Id }),
      handle: ({ caller, client, params }) => {
        const user = users.get(params.id);
        const gone = sso.unlink(user.id, params.provider);
        audit.write(
          { caller, client },
          {
            action: "account.sso_unlinked",
            target: target(user),
            details: { provider: params.provider, name: gone.name },
          },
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
