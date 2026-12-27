import type { Request, Response } from "express";
import type { SignInResult, User } from "../../types/accounts.ts";
import type { Actor } from "../audit/audit.ts";
import { hashToken } from "../crypto/tokens.ts";
import type { Client } from "../http/addresses.ts";
import type { Services } from "../services.ts";
import { toUser } from "../users/users.ts";
import { sessionIdOf } from "./caller.ts";
import {
  clearShortCookie,
  readShortCookie,
  setSessionCookie,
  setShortCookie,
} from "./cookie.ts";
import { can, type Caller } from "./permissions.ts";
import { DAY_MS } from "./sessions.ts";

export interface Context {
  caller: Caller;
  client: Client;
  req: Request;
  res: Response;
}

/** What the cookie holds between the first step and the second. */
interface Waiting {
  user: string;
  /** The provider with single sign on. */
  provider: string | null;
  /** A new password makes this worthless. */
  mark: string;
  until: number;
}

const WAIT_MS = 10 * 60_000;

/** The one who acts is the one who just showed who they are. */
export const self = (user: User, client: Client): Actor => ({
  caller: {
    kind: "user",
    id: user.id,
    name: user.username,
    role: user.role,
    via: { type: "session", id: "" },
  },
  client,
});

/** What happens once somebody showed who they are. */
export function arrivals(services: Services) {
  const { audit, events, rules, secondSteps, sessions } = services;
  const { settings, sso, users, vault } = services;
  const markOf = (id: string) => hashToken(users.get(id).passwordHash ?? "");

  /** The only place that starts a session. */
  function startSession(
    user: User,
    provider: string | null,
    { caller, client, req, res }: Context,
  ) {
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
    if (readShortCookie(req, client, "sign_in")) {
      clearShortCookie(res, client, "sign_in");
    }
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
      ...(provider !== null && { details: { provider } }),
    });
    if (provider !== null) sso.signedIn(provider, user.id);
    const learned = user.role === "admin" && rules.openedBy(client.host);
    if (learned) {
      audit.write(context, { action: "settings.changed", details: learned });
      events.publish("settings.changed", settings.all(), (to) =>
        can(to, "admin"),
      );
    }
    return { status: "signed_in" as const, user: users.signedIn(user.id) };
  }

  return {
    startSession,

    /** Starts a session, or says that a second step is missing. */
    arrive(
      user: User,
      provider: string | null,
      context: Context,
    ): SignInResult {
      const next = secondSteps.next(user, provider !== null);
      if (next === null) return startSession(user, provider, context);
      const waiting: Waiting = {
        user: user.id,
        provider,
        mark: markOf(user.id),
        until: Date.now() + WAIT_MS,
      };
      const sealed = vault.seal("sign-in", JSON.stringify(waiting));
      setShortCookie(context.res, context.client, "sign_in", sealed, WAIT_MS);
      return { status: next === "code" ? "code_needed" : "set_up_needed" };
    },

    /** Who did the first step in this browser, and what they still need. */
    waiting(req: Request, client: Client) {
      const cookie = readShortCookie(req, client, "sign_in");
      if (!cookie) return null;
      let kept: Waiting;
      try {
        kept = JSON.parse(vault.open("sign-in", cookie));
      } catch {
        return null;
      }
      const row = users.find(kept.user);
      if (!row || row.disabled || kept.until < Date.now()) return null;
      if (markOf(row.id) !== kept.mark) return null;
      const { provider } = kept;
      if (provider !== null && !sso.isOn(provider)) return null;
      const user = toUser(row);
      const next = secondSteps.next(user, provider !== null);
      return { user, provider, next };
    },
  };
}
