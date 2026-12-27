import http, { type IncomingMessage, type Server } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocketServer, type WebSocket } from "ws";
import { log } from "../log.ts";
import {
  assertAccess,
  ruleFor,
  type Caller,
  type Identify,
  type Rules,
} from "./authz.ts";
import { Problem } from "./errors.ts";

/** One WebSocket path. Like a route, it needs a line in authz.json. */
export interface SocketRoute {
  method: "WS";
  /** Parts from the caller look like :id. */
  path: string;
  /** Largest message a caller may send, in bytes. */
  maxMessage: number;
  handle(context: {
    socket: WebSocket;
    params: Record<string, string>;
    caller: Caller;
    req: IncomingMessage;
  }): void;
}

function matcher(path: string) {
  const pattern = new RegExp(
    `^${path.replaceAll(".", "\\.").replace(/:(\w+)/g, "(?<$1>[A-Za-z0-9_-]+)")}$`,
  );
  return (pathname: string) => pattern.exec(pathname);
}

function refuse(socket: Duplex, problem: Problem) {
  const body = JSON.stringify({ error: problem.body });
  socket.end(
    `HTTP/1.1 ${problem.status} ${http.STATUS_CODES[problem.status]}\r\n` +
      "Connection: close\r\nContent-Type: application/json\r\n" +
      `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
  );
}

/** A browser may only connect from our own pages. Hosts send no origin. */
function assertOrigin({ headers: { origin, host } }: IncomingMessage) {
  if (origin === undefined) return;
  if (!URL.canParse(origin) || new URL(origin).host !== host) {
    throw new Problem("forbidden", "This page may not connect");
  }
}

/** How long the other side has to say goodbye when the server stops. */
const GOODBYE_MS = 1000;

/** Answers every WebSocket request. Gives a function that ends them all. */
export function serveSockets(
  server: Server,
  routes: SocketRoute[],
  rules: Rules,
  identify: Identify,
): () => void {
  const ready = routes.map((route) => ({
    route,
    rule: ruleFor(rules, route),
    match: matcher(route.path),
    wss: new WebSocketServer({
      noServer: true,
      maxPayload: route.maxMessage,
      perMessageDeflate: false,
    }),
  }));

  server.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const drop = () => socket.destroy();
    socket.on("error", drop);
    const accept = async () => {
      const { pathname } = new URL(req.url ?? "/", "http://localhost");
      for (const { route, rule, match, wss } of ready) {
        const found = match(pathname);
        if (!found) continue;
        assertOrigin(req);
        const caller = await identify(req);
        assertAccess(rule, caller);
        socket.off("error", drop);
        wss.handleUpgrade(req, socket, head, (ws) => {
          ws.on("error", (error) =>
            log.warn("a socket broke", { path: route.path, error }),
          );
          route.handle({
            socket: ws,
            params: { ...found.groups },
            caller,
            req,
          });
        });
        return;
      }
      throw new Problem("not_found", "There is no such socket");
    };
    accept().catch((error: unknown) => {
      if (!(error instanceof Problem)) log.error("a socket failed", { error });
      refuse(
        socket,
        error instanceof Problem
          ? error
          : new Problem("internal", "Something went wrong on the server"),
      );
    });
  });

  return () => {
    const clients = ready.flatMap(({ wss }) => [...wss.clients]);
    for (const client of clients) client.close(1001, "The server stops");
    setTimeout(() => {
      for (const client of clients) client.terminate();
    }, GOODBYE_MS).unref();
  };
}
