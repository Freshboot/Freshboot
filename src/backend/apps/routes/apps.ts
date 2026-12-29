import { z } from "zod";
import { PageQuery, pageOf } from "../../../types/api.ts";
import {
  App,
  AppChange,
  AppUpload,
  Build,
  GitHubToken,
  NewAppUpload,
  NewBuild,
  NewGitHubToken,
  OpenSettings,
  PickChange,
  StorageUse,
} from "../../../types/apps.ts";
import { Id } from "../../../types/common.ts";
import { SystemId } from "../../../types/systems.ts";
import { userOf } from "../../auth/caller.ts";
import { Problem } from "../../http/errors.ts";
import { defineRoute, type Route } from "../../http/route.ts";
import type { Services } from "../../services.ts";

const BINARY = "application/octet-stream";
const byId = z.object({ id: Id });
const bySystem = z.object({ id: Id, system: SystemId });

export function appRoutes(services: Services): Route[] {
  const { apps, builds, appUploads, appStore, audit } = services;
  return [
    defineRoute({
      method: "GET",
      path: "/api/v1/apps",
      tag: "Apps",
      summary: "The apps you may see, newest first",
      query: PageQuery.extend({ q: z.string().max(100).optional() }),
      response: pageOf(App),
      handle: ({ caller, query }) => apps.list(userOf(caller), query),
    }),
    defineRoute({
      method: "GET",
      path: "/api/v1/apps/:id",
      tag: "Apps",
      summary: "One app",
      params: byId,
      response: App,
      handle: ({ caller, params }) =>
        apps.view(apps.get(params.id, caller, "see"), caller),
    }),
    defineRoute({
      method: "GET",
      path: "/api/v1/apps/:id/icon",
      tag: "Apps",
      summary: "The icon of an app",
      params: byId,
      raw: "image/*",
      handle: ({ caller, params, res }) => {
        const app = apps.get(params.id, caller, "see");
        if (!app.icon || !app.iconType) {
          throw new Problem("not_found", "This app has no icon");
        }
        res.set({
          "Content-Type": app.iconType,
          "Cache-Control": "private, max-age=60",
        });
        res.send(app.icon);
      },
    }),
    defineRoute({
      method: "PATCH",
      path: "/api/v1/apps/:id",
      tag: "Apps",
      summary: "Changes an app",
      params: byId,
      body: AppChange,
      response: App,
      handle: ({ caller, client, params, body }) => {
        const app = apps.get(params.id, caller, "change");
        const after = apps.change(app, body);
        audit.write(
          { caller, client },
          {
            action: "app.changed",
            target: { type: "app", id: app.id, name: after.name },
            details: body,
          },
        );
        return apps.view(after, caller);
      },
    }),
    defineRoute({
      method: "DELETE",
      path: "/api/v1/apps/:id",
      tag: "Apps",
      summary: "Deletes an app with all its builds",
      description: "Tests that used it stay.",
      params: byId,
      handle: ({ caller, client, params }) => {
        const app = apps.get(params.id, caller, "change");
        for (const build of apps.builds(app, { limit: 200 }).items) {
          builds.fetching.cancel(build.id);
        }
        apps.remove(app);
        audit.write(
          { caller, client },
          {
            action: "app.deleted",
            target: { type: "app", id: app.id, name: app.name },
          },
        );
      },
    }),
    defineRoute({
      method: "PUT",
      path: "/api/v1/apps/:id/install/:system",
      tag: "Apps",
      summary: "How a system installs and opens the app",
      params: bySystem,
      body: OpenSettings,
      response: App,
      handle: ({ caller, client, params, body }) => {
        const app = apps.get(params.id, caller, "change");
        apps.setOpen(app, params.system, body);
        audit.write(
          { caller, client },
          {
            action: "app.changed",
            target: { type: "app", id: app.id, name: app.name },
            details: { system: params.system, install: body },
          },
        );
        return apps.view(apps.get(app.id, caller, "see"), caller);
      },
    }),
    defineRoute({
      method: "DELETE",
      path: "/api/v1/apps/:id/install/:system",
      tag: "Apps",
      summary: "Goes back to the default way for a system",
      params: bySystem,
      response: App,
      handle: ({ caller, client, params }) => {
        const app = apps.get(params.id, caller, "change");
        apps.setOpen(app, params.system, null);
        audit.write(
          { caller, client },
          {
            action: "app.changed",
            target: { type: "app", id: app.id, name: app.name },
            details: { system: params.system, install: null },
          },
        );
        return apps.view(apps.get(app.id, caller, "see"), caller);
      },
    }),
    defineRoute({
      method: "GET",
      path: "/api/v1/apps/:id/builds",
      tag: "Apps",
      summary: "The builds of an app, newest first",
      params: byId,
      query: PageQuery,
      response: pageOf(Build),
      handle: ({ caller, params, query }) =>
        apps.builds(apps.get(params.id, caller, "see"), query),
    }),
    defineRoute({
      method: "POST",
      path: "/api/v1/builds",
      example: {
        body: {
          link: "https://example.com/releases/hello_1.4.0_amd64.deb",
          name: "Hello",
          version: "1.4.0",
        },
      },
      tag: "Apps",
      summary: "Adds a build from uploads, a link or a web address",
      description:
        "A link to a GitHub repo or release takes the files of the release. Without an app id the build goes to your app of the same name, or a new one. Files of a link are downloaded after the answer, watch the state.",
      body: NewBuild,
      heavy: true,
      response: Build,
      handle: async ({ caller, client, body }) => {
        const build = await builds.add(body, userOf(caller));
        const { app } = apps.getBuild(build.id, caller, "see");
        audit.write(
          { caller, client },
          {
            action: "build.added",
            target: { type: "app", id: app.id, name: app.name },
            details: {
              build: build.id,
              number: build.number,
              source: build.source.kind,
              link: build.source.url,
            },
          },
        );
        return apps.buildView(app, build);
      },
    }),
    defineRoute({
      method: "GET",
      path: "/api/v1/builds/:id",
      tag: "Apps",
      summary: "One build with its files and which system gets which",
      params: byId,
      response: Build,
      handle: ({ caller, params }) => {
        const { app, build } = apps.getBuild(params.id, caller, "see");
        return apps.buildView(app, build);
      },
    }),
    defineRoute({
      method: "DELETE",
      path: "/api/v1/builds/:id",
      tag: "Apps",
      summary: "Deletes a build and its files",
      params: byId,
      handle: ({ caller, client, params }) => {
        const { app, build } = apps.getBuild(params.id, caller, "change");
        builds.fetching.cancel(build.id);
        apps.removeBuild(app, build);
        audit.write(
          { caller, client },
          {
            action: "build.deleted",
            target: { type: "app", id: app.id, name: app.name },
            details: { build: build.id, number: build.number },
          },
        );
      },
    }),
    defineRoute({
      method: "PUT",
      path: "/api/v1/builds/:id/picks/:system",
      tag: "Apps",
      summary: "Picks which file a system gets",
      description: "Later builds of the app pick the file of the same name.",
      params: bySystem,
      body: PickChange,
      response: Build,
      handle: ({ caller, client, params, body }) => {
        const { app, build } = apps.getBuild(params.id, caller, "change");
        builds.choose(app, build, params.system, body.file);
        audit.write(
          { caller, client },
          {
            action: "build.changed",
            target: { type: "app", id: app.id, name: app.name },
            details: {
              build: build.id,
              system: params.system,
              file: body.file,
            },
          },
        );
        const after = apps.getBuild(params.id, caller, "see");
        return apps.buildView(after.app, after.build);
      },
    }),
    defineRoute({
      method: "POST",
      path: "/api/v1/app-uploads",
      tag: "Apps",
      summary: "Starts the upload of a file for a build",
      description:
        "Send the file in pieces with PUT, then make the build with POST /api/v1/builds.",
      body: NewAppUpload,
      heavy: true,
      response: AppUpload,
      handle: ({ caller, body }) =>
        appUploads.create(userOf(caller).id, body.name, body.size),
    }),
    defineRoute({
      method: "GET",
      path: "/api/v1/app-uploads/:id",
      tag: "Apps",
      summary: "How much of an upload is here",
      params: byId,
      response: AppUpload,
      handle: ({ caller, params }) =>
        appUploads.get(params.id, userOf(caller).id),
    }),
    defineRoute({
      method: "PUT",
      path: "/api/v1/app-uploads/:id",
      tag: "Apps",
      summary: "Sends the next piece of an upload",
      description:
        "The body is the piece, at most chunkSize bytes, and offset says where it starts. After a cut, ask how much is here and go on from there.",
      params: byId,
      query: z.object({ offset: z.coerce.number().int().min(0) }),
      rawBody: BINARY,
      response: AppUpload,
      handle: ({ caller, params, query, req }) => {
        if (!req.is(BINARY)) {
          throw new Problem(
            "bad_request",
            `The content type must be ${BINARY}`,
          );
        }
        return appUploads.append(
          params.id,
          userOf(caller).id,
          query.offset,
          req,
        );
      },
    }),
    defineRoute({
      method: "DELETE",
      path: "/api/v1/app-uploads/:id",
      tag: "Apps",
      summary: "Gives up an upload",
      params: byId,
      handle: ({ caller, params }) =>
        appUploads.remove(params.id, userOf(caller).id),
    }),
    defineRoute({
      method: "GET",
      path: "/api/v1/storage",
      tag: "Apps",
      summary: "How much room the builds take",
      response: StorageUse,
      handle: () => ({
        usedBytes: appStore.usedBytes(),
        limitBytes: appStore.limitBytes,
      }),
    }),
    defineRoute({
      method: "GET",
      path: "/api/v1/me/github-token",
      tag: "Your account",
      summary: "Whether you saved a GitHub token",
      response: GitHubToken,
      handle: ({ caller }) => ({
        set: builds.tokens.of(userOf(caller).id) !== null,
      }),
    }),
    defineRoute({
      method: "PUT",
      path: "/api/v1/me/github-token",
      example: { body: { token: "your_personal_access_token" } },
      tag: "Your account",
      summary: "Saves a GitHub token for private repos and higher limits",
      body: NewGitHubToken,
      response: GitHubToken,
      handle: ({ caller, client, body }) => {
        const { id, name } = userOf(caller);
        builds.tokens.set(id, body.token);
        audit.write(
          { caller, client },
          {
            action: "github_token.changed",
            target: { type: "account", id, name },
            details: { set: true },
          },
        );
        return { set: true };
      },
    }),
    defineRoute({
      method: "DELETE",
      path: "/api/v1/me/github-token",
      tag: "Your account",
      summary: "Forgets your GitHub token",
      response: GitHubToken,
      handle: ({ caller, client }) => {
        const { id, name } = userOf(caller);
        builds.tokens.set(id, null);
        audit.write(
          { caller, client },
          {
            action: "github_token.changed",
            target: { type: "account", id, name },
            details: { set: false },
          },
        );
        return { set: false };
      },
    }),
  ];
}
