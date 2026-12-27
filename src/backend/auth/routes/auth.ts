import type { Request, Response } from "express";
import {
  AcceptInvite,
  AuthState,
  LinkCheck,
  LinkInfo,
  NewAccount,
  ResetPassword,
  SignIn,
  SignInResult,
  type User,
} from "../../../types/accounts.ts";
import type { Client } from "../../http/addresses.ts";
import { defineRoute, type Route } from "../../http/route.ts";
import type { Services } from "../../services.ts";
import { toUser } from "../../users/users.ts";
import { sessionIdOf } from "../caller.ts";
import { clearSessionCookie, setSessionCookie } from "../cookie.ts";
import { can, type Caller } from "../permissions.ts";
import { DAY_MS } from "../sessions.ts";

interface Context {
  caller: Caller;
  client: Client;
  req: Request;
  res: Response;
}

export function authRoutes(services: Services): Route[] {
  const { audit, desk, events, links, rules, sessions, settings, users } =
    services;

  /**
   * The only place that starts a session. Everything that proves who somebody
   * is ends here.
   */
  function startSession(user: User, { caller, client, req, res }: Context) {
    // A browser that signs in again does not leave its old session behind.
    const old = sessionIdOf(caller);
    if (caller.kind === "user" && old) sessions.end(caller.id, old);
    const session = sessions.create(user.id, client, req.get("User-Agent"));
    setSessionCookie(
      res,
      client,
      session.token,
      settings.get("sessions.maxDays") * DAY_MS,
    );
    const context: Parameters<typeof audit.write>[0] = {
      caller: {
        kind: "user",
        id: user.id,
        name: user.username,
        role: user.role,
        via: { type: "session", id: session.id },
      },
      client,
    };
    audit.write(context, {
      action: "session.started",
      target: { type: "session", id: session.id, name: user.username },
    });
    const learned = user.role === "admin" && rules.openedBy(client.host);
    if (learned) {
      audit.write(context, { action: "settings.changed", details: learned });
      events.publish("settings.changed", settings.all(), (to) =>
        can(to, "admin"),
      );
    }
    return { status: "signed_in" as const, user: users.signedIn(user.id) };
  }

  return [
    defineRoute({
      method: "GET",
      path: "/api/v1/auth",
      tag: "Sign in",
      summary: "Who you are, and if there is an account at all",
      response: AuthState,
      handle: ({ caller }) => ({
        setup: users.isEmpty(),
        me:
          caller.kind === "user"
            ? {
                user: toUser(users.get(caller.id)),
                role: caller.role,
                via: caller.via.type,
              }
            : null,
      }),
    }),
    defineRoute({
      method: "POST",
      path: "/api/v1/auth/setup",
      tag: "Sign in",
      summary: "Makes the first account and signs in",
      description:
        "The first account is an admin. This only works while there is no account.",
      body: NewAccount,
      response: SignInResult,
      handle: async (context) =>
        startSession(await desk.setup(context.body, context.client), context),
    }),
    defineRoute({
      method: "POST",
      path: "/api/v1/auth/sign-in",
      tag: "Sign in",
      summary: "Signs in and sets the session cookie",
      description:
        "A wrong name and a wrong password get the same answer. After too many tries it is too_many_requests, and Retry-After says how many seconds to wait.",
      body: SignIn,
      response: SignInResult,
      handle: async (context) => {
        const { username, password } = context.body;
        const user = await desk.signIn(username, password, context.client);
        // A second step belongs here, before the session starts.
        return startSession(user, context);
      },
    }),
    defineRoute({
      method: "POST",
      path: "/api/v1/auth/sign-out",
      tag: "Sign in",
      summary: "Ends the session of this browser",
      handle: ({ caller, client, res }) => {
        const id = sessionIdOf(caller);
        if (caller.kind === "user" && id) {
          audit.write(
            { caller, client },
            {
              action: "session.ended",
              target: { type: "session", id, name: caller.name },
            },
          );
          sessions.end(caller.id, id);
        }
        clearSessionCookie(res, client);
      },
    }),
    defineRoute({
      method: "POST",
      path: "/api/v1/auth/link",
      tag: "Sign in",
      summary: "Says what a one time link is for, without using it up",
      body: LinkCheck,
      response: LinkInfo,
      handle: ({ body }) => links.check(body.token),
    }),
    defineRoute({
      method: "POST",
      path: "/api/v1/auth/invite",
      tag: "Sign in",
      summary: "Makes an account with an invite and signs in",
      body: AcceptInvite,
      response: SignInResult,
      handle: async (context) =>
        startSession(
          await desk.acceptInvite(context.body, context.client),
          context,
        ),
    }),
    defineRoute({
      method: "POST",
      path: "/api/v1/auth/reset",
      tag: "Sign in",
      summary: "Sets a new password with a link from an admin",
      description:
        "Every session of the account ends. Sign in with the new password after this.",
      body: ResetPassword,
      handle: ({ body, client }) =>
        desk.resetPassword(body.token, body.password, client),
    }),
  ];
}
