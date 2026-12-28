import { z } from "zod";
import { PageQuery, pageOf } from "../../../types/api.ts";
import { Id } from "../../../types/common.ts";
import {
  CreatedShare,
  NewShare,
  Share,
  ShareRules,
} from "../../../types/share.ts";
import { userOf } from "../../auth/caller.ts";
import { hashPassword } from "../../auth/passwords.ts";
import { pageOfList } from "../../http/paging.ts";
import { defineRoute, type Route } from "../../http/route.ts";
import type { Services } from "../../services.ts";

const tag = "Sharing";

export const shareTarget = ({ id, name }: { id: string; name: string }) => ({
  type: "link",
  id,
  name,
});

export function shareRoutes({ audit, shares }: Services): Route[] {
  return [
    defineRoute({
      method: "GET",
      path: "/api/v1/shares",
      example: { query: { all: "true" } },
      tag,
      summary: "Your shared links that have not ended, newest first",
      query: PageQuery.extend({
        test: Id.optional(),
        build: Id.optional(),
        /** Those of one person, for admins. */
        by: Id.optional(),
        /** Those of everyone, for admins. */
        all: z.stringbool().optional(),
      }),
      response: pageOf(Share),
      handle: ({ caller, query: { test, build, by, all, ...page } }) =>
        pageOfList(
          shares.list(userOf(caller), {
            ...(test !== undefined && { test }),
            ...(build !== undefined && { build }),
            ...(by !== undefined && { by }),
            ...(all !== undefined && { all }),
          }),
          page,
        ),
    }),
    defineRoute({
      method: "GET",
      path: "/api/v1/share-rules",
      tag,
      summary: "What links may do on this server",
      response: ShareRules,
      handle: ({ caller }) => shares.rules(userOf(caller)),
    }),
    defineRoute({
      method: "POST",
      path: "/api/v1/shares",
      tag,
      summary: "Makes a link to a machine, a test, a result or a build",
      description:
        "A live link shows a running machine or a whole test. A result link shows what is left of one. A fresh link opens new clean machines with a build for whoever opens it. The link is only in this answer. It never gives more than you may do yourself, and ends when you lose that right.",
      body: NewShare,
      response: CreatedShare,
      handle: async ({ body, caller, client }) => {
        const hash =
          body.password === undefined
            ? null
            : await hashPassword(body.password);
        const made = shares.create(body, userOf(caller), hash);
        const { share } = made;
        audit.write(
          { caller, client },
          {
            action: "share.created",
            target: shareTarget(share),
            details: {
              terms: share.terms,
              expiresAt: share.expiresAt,
              password: share.password,
            },
          },
        );
        return made;
      },
    }),
    defineRoute({
      method: "DELETE",
      path: "/api/v1/shares/:id",
      tag,
      summary: "Ends a link at once, also for everyone who has it open",
      description: "Machines that a fresh link opened are closed.",
      params: z.object({ id: Id }),
      handle: ({ params, caller, client }) => {
        const share = shares.revoke(params.id, userOf(caller));
        audit.write(
          { caller, client },
          { action: "share.revoked", target: shareTarget(share) },
        );
      },
    }),
  ];
}
