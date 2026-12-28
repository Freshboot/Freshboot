import { z } from "zod";
import {
  FollowState,
  NewFollow,
  NewWebhook,
  NoticeList,
  WebhookState,
} from "../../../types/follow.ts";
import { PageQuery } from "../../../types/api.ts";
import { Id } from "../../../types/common.ts";
import { userOf } from "../../auth/caller.ts";
import type { Caller } from "../../auth/permissions.ts";
import type { Client } from "../../http/addresses.ts";
import { pageOfList } from "../../http/paging.ts";
import { defineRoute, type Route } from "../../http/route.ts";
import type { Services } from "../../services.ts";

const byId = z.object({ id: Id });

export function followRoutes(services: Services): Route[] {
  const { apps, follows, notify, audit } = services;

  const followState = (appId: string) => ({ follow: follows.view(appId) });
  const webhookState = (scope: string) => ({
    webhook: notify.webhookOf(scope),
  });
  /** Writes down a change to an app, never a token or a webhook address. */
  const wrote = (
    by: { caller: Caller; client: Client },
    action: "follow.changed" | "follow.removed" | "webhook.changed",
    app: { id: string; name: string },
    details: Record<string, unknown> = {},
  ) =>
    audit.write(by, {
      action,
      target: { type: "app", id: app.id, name: app.name },
      details,
    });

  return [
    defineRoute({
      method: "GET",
      path: "/api/v1/apps/:id/follow",
      tag: "Follow",
      summary: "The repo an app follows",
      params: byId,
      response: FollowState,
      handle: ({ caller, params }) =>
        followState(apps.get(params.id, caller, "see").id),
    }),
    defineRoute({
      method: "PUT",
      path: "/api/v1/apps/:id/follow",
      example: {
        body: {
          link: "https://github.com/example/hello",
          token: "your_personal_access_token",
        },
      },
      tag: "Follow",
      summary: "Follows a repo, so new releases become builds",
      description:
        "Takes a repo on GitHub, GitLab, Gitea or Forgejo, also on your own server. The newest release is added right away, later ones once their files stopped changing. A token is stored sealed and never given back.",
      params: byId,
      body: NewFollow,
      heavy: true,
      response: FollowState,
      handle: async ({ caller, client, params, body }) => {
        const app = apps.get(params.id, caller, "change");
        await follows.set(app, body);
        const { token, ...details } = body;
        wrote({ caller, client }, "follow.changed", app, {
          ...details,
          ...(token !== undefined && { token: token !== null }),
        });
        return followState(app.id);
      },
    }),
    defineRoute({
      method: "DELETE",
      path: "/api/v1/apps/:id/follow",
      tag: "Follow",
      summary: "Stops following. The builds stay",
      params: byId,
      response: FollowState,
      handle: ({ caller, client, params }) => {
        const app = apps.get(params.id, caller, "change");
        follows.remove(app.id);
        wrote({ caller, client }, "follow.removed", app);
        return followState(app.id);
      },
    }),
    defineRoute({
      method: "POST",
      path: "/api/v1/apps/:id/follow/check",
      tag: "Follow",
      summary: "Checks for new releases now",
      params: byId,
      heavy: true,
      response: FollowState,
      handle: async ({ caller, params }) => {
        const app = apps.get(params.id, caller, "change");
        await follows.check(app.id);
        return followState(app.id);
      },
    }),
    defineRoute({
      method: "GET",
      path: "/api/v1/apps/:id/webhook",
      tag: "Follow",
      summary: "The webhook of an app",
      params: byId,
      response: WebhookState,
      handle: ({ caller, params }) =>
        webhookState(apps.get(params.id, caller, "change").id),
    }),
    defineRoute({
      method: "PUT",
      path: "/api/v1/apps/:id/webhook",
      tag: "Follow",
      summary: "Sends news of an app to an address",
      description:
        "A message for a new build, a test that is ready and a test that failed, as JSON or in the form of Discord, Slack or ntfy.",
      params: byId,
      body: NewWebhook,
      response: WebhookState,
      handle: ({ caller, client, params, body }) => {
        const app = apps.get(params.id, caller, "change");
        notify.setWebhook(app.id, body.url, body.format);
        wrote({ caller, client }, "webhook.changed", app, {
          format: body.format,
        });
        return webhookState(app.id);
      },
    }),
    defineRoute({
      method: "DELETE",
      path: "/api/v1/apps/:id/webhook",
      tag: "Follow",
      summary: "Removes the webhook of an app",
      params: byId,
      response: WebhookState,
      handle: ({ caller, client, params }) => {
        const app = apps.get(params.id, caller, "change");
        notify.removeWebhook(app.id);
        wrote({ caller, client }, "webhook.changed", app, { format: null });
        return webhookState(app.id);
      },
    }),
    defineRoute({
      method: "GET",
      path: "/api/v1/webhook",
      tag: "Settings",
      summary: "The webhook for every app of the server",
      response: WebhookState,
      handle: () => webhookState("server"),
    }),
    defineRoute({
      method: "PUT",
      path: "/api/v1/webhook",
      tag: "Settings",
      summary: "Sends news of every app to an address",
      body: NewWebhook,
      response: WebhookState,
      handle: ({ caller, client, body }) => {
        notify.setWebhook("server", body.url, body.format);
        audit.write(
          { caller, client },
          { action: "webhook.changed", details: { format: body.format } },
        );
        return webhookState("server");
      },
    }),
    defineRoute({
      method: "DELETE",
      path: "/api/v1/webhook",
      tag: "Settings",
      summary: "Removes the webhook of the server",
      response: WebhookState,
      handle: ({ caller, client }) => {
        notify.removeWebhook("server");
        audit.write(
          { caller, client },
          { action: "webhook.changed", details: { format: null } },
        );
        return webhookState("server");
      },
    }),
    defineRoute({
      method: "GET",
      path: "/api/v1/notices",
      tag: "Your account",
      summary: "News about your apps, newest first",
      query: PageQuery,
      response: NoticeList,
      handle: ({ caller, query }) =>
        pageOfList(notify.list(userOf(caller)), query),
    }),
    defineRoute({
      method: "DELETE",
      path: "/api/v1/notices/:id",
      tag: "Your account",
      summary: "Takes a notice away",
      params: byId,
      handle: ({ caller, params }) => notify.dismiss(params.id, userOf(caller)),
    }),
  ];
}
