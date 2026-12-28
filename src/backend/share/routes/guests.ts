import { z } from "zod";
import {
  ChangePage,
  ChangePageQuery,
  ChangeTree,
  ChangeTreeQuery,
} from "../../../types/changes.ts";
import { Id } from "../../../types/common.ts";
import { GuestName, OpenShare, Shared } from "../../../types/share.ts";
import { SystemId } from "../../../types/systems.ts";
import { Sites } from "../../../types/network.ts";
import { guestOf } from "../../auth/caller.ts";
import type { Caller } from "../../auth/permissions.ts";
import { setGuestCookie } from "../../auth/cookie.ts";
import { Problem } from "../../http/errors.ts";
import { defineRoute, type Route } from "../../http/route.ts";
import { sendArtifact } from "../../results/routes/artifacts.ts";
import {
  ChangeDownload,
  changePage,
  changeTree,
  sendChanges,
} from "../../results/routes/changes.ts";
import type { Services } from "../../services.ts";
import { shareTarget } from "./shares.ts";

const tag = "Shared links";
/** Several changes in a row are one message. */
const TOGETHER_MS = 150;
/** Notices what sends no news, like a link that ends or a new file. */
const LOOK_MS = 3000;
const KEEP_ALIVE_MS = 20_000;
/** Open event streams of one guest. */
const MAX_STREAMS = 6;

/** What a browser with a shared link can do. */
export function guestRoutes(services: Services): Route[] {
  const { artifacts, audit, connections, gate, records, screens, shares } =
    services;
  const params = z.object({ share: Id });
  const streams = new Map<string, number>();
  const shown = (id: string, caller: Caller) => {
    shares.assertShows(guestOf(caller), id);
    const found = artifacts.find(id);
    if (!found) throw new Problem("not_found", "There is no such file");
    return found;
  };
  return [
    defineRoute({
      method: "POST",
      path: "/api/v1/share-sessions",
      tag,
      summary: "Opens a shared link with the token after its #",
      description:
        "Sets a cookie that counts for this link only. The codes sign_in_needed, password_needed and wrong_password say what is missing. link_not_valid is every link that ended or never was.",
      body: OpenShare,
      response: z.object({ id: Id }),
      handle: async ({ body, caller, client, res }) => {
        const { row, token, expiresAt } = await shares.open(
          body.token,
          body.password,
          caller,
          client,
        );
        setGuestCookie(res, client, row.id, token, expiresAt);
        if (row.lastUsedAt === null) {
          audit.write(
            { caller, client },
            { action: "share.used", target: shareTarget(row) },
          );
        }
        return { id: row.id };
      },
    }),
    defineRoute({
      method: "GET",
      path: "/api/v1/shared/:share",
      tag,
      summary: "What a shared link shows",
      params,
      response: Shared,
      handle: ({ caller }) => shares.viewFor(guestOf(caller)),
    }),
    defineRoute({
      method: "GET",
      path: "/api/v1/shared/:share/events",
      tag,
      summary: "The same again whenever it changes, as server sent events",
      description:
        "Each event has the name shared and all of it as JSON. The stream ends when the link does.",
      params,
      raw: "text/event-stream",
      handle: ({ caller, res }) => {
        const guest = guestOf(caller);
        const open = streams.get(guest.id) ?? 0;
        if (open >= MAX_STREAMS) {
          throw new Problem("too_many_requests", "Too many open tabs");
        }
        let sent = "";
        let soon: NodeJS.Timeout | undefined;
        const look = () => {
          soon = undefined;
          // It closes a moment after it ended.
          if (res.writableEnded) return;
          try {
            const text = JSON.stringify(Shared.parse(shares.viewFor(guest)));
            // One that does not read gets the newest once it does.
            if (text === sent || res.writableNeedDrain) return;
            sent = text;
            res.write(`event: shared\ndata: ${text}\n\n`);
          } catch (error) {
            if (!(error instanceof Problem)) throw error;
            res.end();
          }
        };
        // Finds out if there is anything before the answer begins.
        shares.viewFor(guest);
        streams.set(guest.id, open + 1);
        res.writeHead(200, {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-store, no-transform",
          "X-Accel-Buffering": "no",
        });
        look();
        const onNews = () => (soon ??= setTimeout(look, TOGETHER_MS));
        records.news.on("changed", onNews);
        const timer = setInterval(look, LOOK_MS);
        const alive = setInterval(() => {
          if (!res.writableEnded) res.write(":\n\n");
        }, KEEP_ALIVE_MS);
        const unwatch = gate.watch(caller, () => res.end());
        res.on("close", () => {
          records.news.off("changed", onNews);
          clearTimeout(soon);
          clearInterval(timer);
          clearInterval(alive);
          unwatch();
          const left = (streams.get(guest.id) ?? 1) - 1;
          if (left > 0) streams.set(guest.id, left);
          else streams.delete(guest.id);
        });
      },
    }),
    defineRoute({
      method: "PATCH",
      path: "/api/v1/shared/:share/me",
      tag,
      summary: "Gives yourself a name that others see",
      params,
      body: z.strictObject({ name: GuestName }),
      response: Shared,
      handle: ({ body, caller }) => {
        const guest = shares.rename(guestOf(caller), body.name);
        screens.rename(guest);
        return shares.viewFor(guest);
      },
    }),
    defineRoute({
      method: "GET",
      path: "/api/v1/shared/:share/artifacts/:id",
      tag,
      summary: "The content of a file the link shows",
      params: params.extend({ id: Id }),
      raw: "application/octet-stream",
      handle: ({ params, caller, res }) =>
        sendArtifact(res, shown(params.id, caller)),
    }),
    defineRoute({
      method: "GET",
      path: "/api/v1/shared/:share/artifacts/:id/changes",
      tag,
      summary: "What an app added, changed and removed on a machine",
      params: params.extend({ id: Id }),
      query: ChangePageQuery.omit({ against: true }),
      response: ChangePage,
      handle: ({ params, query, caller }) =>
        changePage(shown(params.id, caller), query),
    }),
    defineRoute({
      method: "GET",
      path: "/api/v1/shared/:share/artifacts/:id/changes/tree",
      tag,
      summary: "The files and folders that changed, one level of the tree",
      params: params.extend({ id: Id }),
      query: ChangeTreeQuery.omit({ against: true }),
      response: ChangeTree,
      handle: ({ params, query, caller }) =>
        changeTree(shown(params.id, caller), query),
    }),
    defineRoute({
      method: "GET",
      path: "/api/v1/shared/:share/artifacts/:id/changes/download",
      tag,
      summary: "All changes as one JSON or CSV file, with the hidden ones",
      params: params.extend({ id: Id }),
      query: ChangeDownload,
      raw: "application/octet-stream",
      handle: ({ params, query, caller, res }) =>
        sendChanges(res, shown(params.id, caller), query.format),
    }),
    defineRoute({
      method: "GET",
      path: "/api/v1/shared/:share/machines/:id/sites",
      tag,
      summary: "What a machine of the link connected to",
      params: params.extend({ id: Id }),
      response: Sites,
      handle: ({ params, caller }) =>
        connections.sites([shares.sitesOf(guestOf(caller), params.id)]),
    }),
    defineRoute({
      method: "POST",
      path: "/api/v1/shared/:share/machines",
      tag,
      summary: "Opens new clean machines with the build of a fresh link",
      description:
        "The code link_used_up means it was opened as often as it may be, no_room that too many of its machines are open right now.",
      params,
      body: z.strictObject({
        /** Some of those the link offers. Missing means all. */
        systems: z.array(SystemId).min(1).max(10).optional(),
      }),
      response: Shared,
      heavy: true,
      handle: ({ body, caller, client }) => {
        const guest = guestOf(caller);
        const { id, name } = shares.start(guest, body.systems, client);
        audit.write(
          { caller, client },
          {
            action: "test.created",
            target: { type: "test", id, name },
            details: { link: guest.share },
          },
        );
        return shares.viewFor(guest);
      },
    }),
    defineRoute({
      method: "POST",
      path: "/api/v1/shared/:share/close",
      tag,
      summary: "Closes the machines you opened with a fresh link",
      params,
      response: Shared,
      handle: ({ caller, client }) => {
        const guest = guestOf(caller);
        const { id, name } = shares.close(guest);
        audit.write(
          { caller, client },
          {
            action: "test.closed",
            target: { type: "test", id, name },
            details: { link: guest.share },
          },
        );
        return shares.viewFor(guest);
      },
    }),
  ];
}
