import { defineRoute, type Route } from "../../http/route.ts";
import type { Services } from "../../services.ts";
import type { PublishedEvent } from "../bus.ts";

const KEEP_ALIVE_MS = 20_000;
/** A browser that is this far behind is cut. It comes back and catches up. */
const MAX_WAITING_BYTES = 4 * 1024 * 1024;

export function eventRoutes({ events, gate }: Services): Route[] {
  return [
    defineRoute({
      method: "GET",
      path: "/api/v1/events",
      tag: "Events",
      summary: "News about everything you may see, as server sent events",
      description:
        'Every event has a name and JSON data. The event "reset" means: load what you show from the API now, because earlier news is missing. It comes first on a new stream. A stream that comes back with Last-Event-ID gets what it missed instead.',
      raw: "text/event-stream",
      handle({ req, res, caller }) {
        res.writeHead(200, {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-store, no-transform",
          "X-Accel-Buffering": "no",
        });
        // It closes a moment after it ended, and news still comes until then.
        const put = (text: string) => {
          if (!res.writableEnded) res.write(text);
        };
        const write = (id: string, event: string, data: unknown) => {
          put(`id: ${id}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
          if (res.writableLength > MAX_WAITING_BYTES) res.destroy();
        };
        const send = ({ id, event, data, audience }: PublishedEvent) => {
          if (audience(caller)) write(id, event, data);
        };
        const last = req.get("Last-Event-ID");
        const missed = last ? events.since(last) : null;
        if (missed) missed.forEach(send);
        else write(events.lastId, "reset", {});
        const stop = events.subscribe(send);
        const alive = setInterval(() => put(":\n\n"), KEEP_ALIVE_MS);
        // The browser comes back at once and is asked again who it is.
        const unwatch = gate.watch(caller, () => res.end());
        res.on("close", () => {
          unwatch();
          clearInterval(alive);
          stop();
        });
      },
    }),
  ];
}
