import {
  AcceptInvite,
  AuthState,
  FirstCode,
  FirstCodeResult,
  LinkCheck,
  LinkInfo,
  NewAccount,
  NewSecondStep,
  ResetPassword,
  SecondStep,
  SignIn,
  SignInResult,
} from "../../../types/accounts.ts";
import { Problem } from "../../http/errors.ts";
import { defineRoute, type Route } from "../../http/route.ts";
import type { Services } from "../../services.ts";
import { toUser } from "../../users/users.ts";
import { arrivals, self, type Context } from "../arrivals.ts";
import { sessionIdOf } from "../caller.ts";
import { clearSessionCookie, clearShortCookie } from "../cookie.ts";
import { limitsFor } from "../limits.ts";

/** For routes after the first step. */
const notWaiting = () =>
  new Problem("unauthorized", "That took too long. Sign in again");

export function authRoutes(services: Services): Route[] {
  const { audit, desk, links, secondSteps, sessions, settings, sso, users } =
    services;
  const { arrive, startSession, waiting } = arrivals(services);

  /** Who did the first step in this browser and needs this one now. */
  function waitingFor(next: "code" | "set_up", { req, client }: Context) {
    const found = waiting(req, client);
    if (found?.next !== next) throw notWaiting();
    return found;
  }

  return [
    defineRoute({
      method: "GET",
      path: "/api/v1/auth",
      tag: "Sign in",
      summary: "Who you are, and if there is an account at all",
      response: AuthState,
      handle: ({ caller, client, req }) => ({
        setup: users.isEmpty(),
        waiting:
          caller.kind === "user" ? null : (waiting(req, client)?.next ?? null),
        passwords: desk.passwords(),
        sso: sso.choices(),
        me:
          caller.kind === "user"
            ? {
                user: toUser(users.get(caller.id)),
                role: caller.role,
                via: caller.via.type,
                limits: limitsFor(caller.role, settings),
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
        startSession(
          await desk.setup(context.body, context.client),
          null,
          context,
        ),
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
        return arrive(user, null, context);
      },
    }),
    defineRoute({
      method: "POST",
      path: "/api/v1/auth/second-step",
      tag: "Sign in",
      summary: "Finishes signing in with a code",
      description:
        "After sign in said code_needed. The code comes from the authenticator app or is one of the backup codes, and works once. A wrong one is wrong_code.",
      body: SecondStep,
      response: SignInResult,
      handle: (context) => {
        const { user, provider } = waitingFor("code", context);
        const { caller, client, body } = context;
        secondSteps.assertCode(user.id, body.code, { caller, client });
        return startSession(user, provider, context);
      },
    }),
    defineRoute({
      method: "POST",
      path: "/api/v1/auth/second-step/begin",
      tag: "Sign in",
      summary: "Begins to set up two step codes while signing in",
      description: "After sign in said set_up_needed.",
      response: NewSecondStep,
      handle: (context) =>
        secondSteps.begin(waitingFor("set_up", context).user.id),
    }),
    defineRoute({
      method: "POST",
      path: "/api/v1/auth/second-step/turn-on",
      tag: "Sign in",
      summary: "Turns on two step codes and finishes signing in",
      body: FirstCode,
      response: FirstCodeResult,
      handle: (context) => {
        const { user, provider } = waitingFor("set_up", context);
        const { codes } = secondSteps.turnOn(
          user.id,
          context.body,
          self(user, context.client),
        );
        return { codes, user: startSession(user, provider, context).user };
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
        clearShortCookie(res, client, "sign_in");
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
        arrive(
          await desk.acceptInvite(context.body, context.client),
          null,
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
