import { z } from "zod";
import { PageQuery, pageOf } from "../../../types/api.ts";
import {
  Download,
  Metrics,
  MetricsToken,
  ServerInfo,
} from "../../../types/server-info.ts";
import { Problem } from "../../http/errors.ts";
import { pageOfList } from "../../http/paging.ts";
import { defineRoute, type Route } from "../../http/route.ts";
import type { Services } from "../../services.ts";
import { diagnostics, serverInfo } from "../info.ts";

const tag = "Server";

export function serverInfoRoutes(services: Services): Route[] {
  const { audit, downloads, metrics } = services;
  return [
    defineRoute({
      method: "GET",
      path: "/api/v1/downloads",
      tag,
      summary: "The command line tool this server offers",
      description:
        "It has the version of the server. Get a file from /downloads/{id} and check its sha256.",
      query: PageQuery,
      response: pageOf(Download),
      handle: ({ query }) => pageOfList(downloads.list(), query),
    }),
    defineRoute({
      method: "GET",
      path: "/downloads/:file",
      tag,
      summary: "The command line tool for one system",
      params: z.object({ file: z.string().max(64) }),
      raw: "application/octet-stream",
      handle: ({ params, res }) => {
        const found = downloads.pathOf(params.file);
        if (found === undefined) {
          throw new Problem("not_found", "There is no such file");
        }
        const name = params.file.endsWith(".exe")
          ? "freshboot.exe"
          : "freshboot";
        res
          .type("application/octet-stream")
          .download(found, name, { dotfiles: "allow" });
      },
    }),
    defineRoute({
      method: "GET",
      path: "/api/v1/server",
      tag,
      summary: "Version, start time and what takes the disk",
      response: ServerInfo,
      handle: () => serverInfo(services),
    }),
    defineRoute({
      method: "GET",
      path: "/api/v1/server/diagnostics",
      tag,
      summary: "A file for a bug report",
      description:
        "Versions, checks, facts about the hosts and the last errors. Names, addresses and secrets are taken out. Look through it before you post it anyway.",
      raw: "application/json",
      handle: async ({ caller, client, res }) => {
        const file = await diagnostics(services);
        audit.write({ caller, client }, { action: "diagnostics.downloaded" });
        res.set({
          "Content-Type": "application/json; charset=utf-8",
          "Content-Disposition":
            'attachment; filename="freshboot-diagnostics.json"',
        });
        res.send(`${JSON.stringify(file, null, 2)}\n`);
      },
    }),
    defineRoute({
      method: "GET",
      path: "/api/v1/server/metrics",
      tag,
      summary: "Whether metrics are on",
      response: Metrics,
      handle: () => metrics.state(),
    }),
    defineRoute({
      method: "POST",
      path: "/api/v1/server/metrics",
      tag,
      summary: "Turns metrics on and makes a token for them",
      description:
        "Send it as Authorization: Bearer to /metrics. It is only in this answer. An older token stops working.",
      response: MetricsToken,
      handle: ({ caller, client }) => {
        const token = metrics.turnOn();
        audit.write(
          { caller, client },
          { action: "metrics.changed", details: { on: true } },
        );
        return { ...metrics.state(), token };
      },
    }),
    defineRoute({
      method: "DELETE",
      path: "/api/v1/server/metrics",
      tag,
      summary: "Turns metrics off",
      handle: ({ caller, client }) => {
        metrics.turnOff();
        audit.write(
          { caller, client },
          { action: "metrics.changed", details: { on: false } },
        );
      },
    }),
    defineRoute({
      method: "GET",
      path: "/metrics",
      tag,
      summary: "Numbers for Prometheus",
      description: "404 while metrics are off.",
      raw: "text/plain",
      handle: ({ req, res }) => {
        if (!metrics.state().on) {
          throw new Problem("not_found", "Metrics are off");
        }
        const token = /^Bearer (\S+)$/i.exec(req.get("Authorization") ?? "");
        if (!metrics.isToken(token?.[1] ?? "")) {
          throw new Problem("unauthorized", "The token is wrong");
        }
        res.set({
          "Content-Type": "text/plain; version=0.0.4; charset=utf-8",
          "Cache-Control": "no-store",
        });
        res.send(metrics.text());
      },
    }),
  ];
}
