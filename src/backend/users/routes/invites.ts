import { z } from "zod";
import { CreatedInvite, Invite, NewInvite } from "../../../types/accounts.ts";
import { PageQuery, pageOf } from "../../../types/api.ts";
import { Id } from "../../../types/common.ts";
import { userOf } from "../../auth/caller.ts";
import { pageOfList } from "../../http/paging.ts";
import { defineRoute, type Route } from "../../http/route.ts";
import type { Services } from "../../services.ts";

export function inviteRoutes({ audit, links }: Services): Route[] {
  return [
    defineRoute({
      method: "GET",
      path: "/api/v1/invites",
      tag: "Accounts",
      summary: "Invites nobody used yet",
      query: PageQuery,
      response: pageOf(Invite),
      handle: ({ query }) => pageOfList(links.invites(), query),
    }),
    defineRoute({
      method: "POST",
      path: "/api/v1/invites",
      tag: "Accounts",
      summary: "Makes a link that lets one person make an account",
      description:
        "Give the link to the person yourself, Freshboot sends no mail. It is only in this answer and works once.",
      body: NewInvite,
      response: CreatedInvite,
      handle: ({ body, caller, client }) => {
        const created = links.invite(
          body.role,
          body.expiresInDays,
          userOf(caller).id,
        );
        audit.write(
          { caller, client },
          {
            action: "invite.created",
            target: { type: "invite", id: created.invite.id, name: body.role },
            details: { role: body.role, expiresAt: created.expiresAt },
          },
        );
        return created;
      },
    }),
    defineRoute({
      method: "DELETE",
      path: "/api/v1/invites/:id",
      tag: "Accounts",
      summary: "Deletes an invite, so its link stops working",
      params: z.object({ id: Id }),
      handle: ({ caller, client, params: { id } }) => {
        links.removeInvite(id);
        audit.write(
          { caller, client },
          {
            action: "invite.deleted",
            target: { type: "invite", id, name: id },
          },
        );
      },
    }),
  ];
}
