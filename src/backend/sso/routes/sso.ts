import { z } from "zod";
import { Confirm } from "../../../types/accounts.ts";
import { pageOf, PageQuery } from "../../../types/api.ts";
import { Id } from "../../../types/common.ts";
import {
  SsoAccount,
  SsoProvider,
  SsoProviderInput,
  SsoStart,
  SsoTest,
} from "../../../types/sso.ts";
import { arrivals } from "../../auth/arrivals.ts";
import { sessionIdOf, userOf } from "../../auth/caller.ts";
import {
  clearShortCookie,
  readShortCookie,
  setShortCookie,
} from "../../auth/cookie.ts";
import type { Client } from "../../http/addresses.ts";
import { pageOfList } from "../../http/paging.ts";
import { defineRoute, type Route } from "../../http/route.ts";
import { log } from "../../log.ts";
import type { Services } from "../../services.ts";
import { SsoFailure, TRIP_MS } from "../sso.ts";

const params = z.object({ id: Id });
const tag = "Single sign on";

export function ssoRoutes(services: Services): Route[] {
  const { audit, desk, settings, sso } = services;
  const { arrive } = arrivals(services);
  const baseFor = ({ https, host }: Client) =>
    settings.get("server.publicUrl") ??
    `${https ? "https" : "http"}://${host ?? "localhost"}`;

  return [
    defineRoute({
      method: "POST",
      path: "/api/v1/auth/sso/:id",
      tag,
      summary: "Begins to sign in at a provider",
      description:
        "Open the address in the same browser. The provider sends it back here, and then it is signed in.",
      params,
      response: SsoStart,
      handle: async ({ params, client, res }) => {
        const { address, trip } = await sso.begin(
          params.id,
          baseFor(client),
          null,
          client,
        );
        setShortCookie(res, client, "sso", trip, TRIP_MS);
        return { address };
      },
    }),
    defineRoute({
      method: "GET",
      path: "/api/v1/auth/sso/:id/callback",
      tag,
      summary: "Where a provider sends the browser back to",
      description:
        "Only for browsers that began here. It always answers with a redirect to a page.",
      params,
      raw: "text/html",
      handle: async (context) => {
        const { params, caller, client, req, res } = context;
        const search = new URLSearchParams(req.originalUrl.split("?")[1] ?? "");
        const trip = readShortCookie(req, client, "sso");
        const signedIn =
          caller.kind === "user" && sessionIdOf(caller) ? caller.id : null;
        // The page after this must not tell anyone the code.
        res.set("Referrer-Policy", "no-referrer");
        try {
          const { user, linked } = await sso.finish(params.id, trip, search, {
            signedIn,
            client,
          });
          clearShortCookie(res, client, "sso");
          if (!linked) arrive(user, params.id, context);
          res.redirect(303, linked ? "/settings/password?sso=linked" : "/");
        } catch (error) {
          if (!(error instanceof SsoFailure)) {
            log.error("single sign on failed", { provider: params.id, error });
          }
          const { problem, user, message } =
            error instanceof SsoFailure
              ? error
              : new SsoFailure("failed", "The server had a problem");
          // Without a trip anyone could fill the log by opening this address.
          if (trip !== undefined) {
            audit.write(
              { caller, client },
              {
                action: "session.started",
                ...(user && {
                  target: { type: "account", id: user.id, name: user.username },
                }),
                details: { provider: params.id, reason: problem, message },
                ok: false,
              },
            );
          }
          const page = signedIn === null ? "/" : "/settings/password";
          res.redirect(303, `${page}?sso=${problem}`);
        }
      },
    }),
    defineRoute({
      method: "GET",
      path: "/api/v1/me/sso",
      tag,
      summary: "Accounts at providers that you can sign in with",
      response: pageOf(SsoAccount),
      handle: ({ caller }) => ({
        items: sso.accountsOf(userOf(caller).id),
        next: null,
      }),
    }),
    defineRoute({
      method: "POST",
      path: "/api/v1/me/sso/:id",
      tag,
      summary: "Begins to add an account at a provider to yours",
      description:
        "Works like signing in. An account with a password needs it here once more.",
      params,
      body: Confirm,
      response: SsoStart,
      handle: async ({ params, body, caller, client, res }) => {
        const { id } = userOf(caller);
        await desk.confirm(id, body.password, { client });
        const { address, trip } = await sso.begin(
          params.id,
          baseFor(client),
          id,
          client,
        );
        setShortCookie(res, client, "sso", trip, TRIP_MS);
        return { address };
      },
    }),
    defineRoute({
      method: "DELETE",
      path: "/api/v1/me/sso/:id",
      tag,
      summary: "Takes an account at a provider away from yours",
      description: "Not when it is the only way to sign in.",
      params,
      handle: ({ params, caller, client }) => {
        const { id, name } = userOf(caller);
        const gone = sso.unlink(id, params.id);
        audit.write(
          { caller, client },
          {
            action: "account.sso_unlinked",
            target: { type: "account", id, name },
            details: { provider: params.id, name: gone.name },
          },
        );
      },
    }),
    defineRoute({
      method: "GET",
      path: "/api/v1/sso/providers",
      tag,
      summary: "The providers people can sign in at",
      query: PageQuery,
      response: pageOf(SsoProvider),
      handle: ({ query, client }) =>
        pageOfList(sso.list(baseFor(client)), query),
    }),
    defineRoute({
      method: "PUT",
      path: "/api/v1/sso/providers/:id",
      tag,
      summary: "Adds a provider with an id you pick, or changes it",
      description:
        "The id is part of the redirect address, so that can be given to the provider first.",
      params,
      body: SsoProviderInput,
      response: SsoProvider,
      handle: ({ params, body, caller, client }) => {
        const provider = sso.save(params.id, body, baseFor(client));
        const { clientSecret, ...details } = body;
        audit.write(
          { caller, client },
          {
            action: "sso_provider.changed",
            target: { type: "provider", id: provider.id, name: provider.name },
            details: { ...details, secretChanged: clientSecret !== undefined },
          },
        );
        return provider;
      },
    }),
    defineRoute({
      method: "POST",
      path: "/api/v1/sso/providers/:id/test",
      tag,
      summary: "Tries a provider before it is saved",
      description:
        "It checks the address, the keys, the clocks, the client and the redirect address as far as that works without a person who signs in.",
      params,
      body: SsoProviderInput,
      heavy: true,
      response: SsoTest,
      handle: ({ params, body, client }) =>
        sso.test(params.id, body, baseFor(client)),
    }),
    defineRoute({
      method: "DELETE",
      path: "/api/v1/sso/providers/:id",
      tag,
      summary: "Deletes a provider",
      description:
        "Accounts stay, but nobody gets in this way any more. Not while passwords are off and it is the only way in.",
      params,
      handle: ({ params, caller, client }) => {
        const name = sso.remove(params.id);
        audit.write(
          { caller, client },
          {
            action: "sso_provider.deleted",
            target: { type: "provider", id: params.id, name },
          },
        );
      },
    }),
  ];
}
