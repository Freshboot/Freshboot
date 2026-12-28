import http, { type IncomingMessage, type Server } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocketServer, type WebSocket } from "ws";
import { log } from "../log.ts";
import type { Gate } from "../auth/gate.ts";
import type { Caller } from "../auth/permissions.ts";
import type { Client } from "./addresses.ts";
import { assertAccess, ruleFor, type Rules } from "./authz.ts";
import { Problem } from "./errors.ts";

/** One WebSocket path. Like a route, it needs a line in authz.json. */
export interface SocketRoute {
  method: "WS";
  /** Parts from the caller look like :id. */
  path: string;
  /** Largest message a caller may send, in bytes. */
  maxMessage: number;
  /** Throws a Problem before the socket opens, for what depends on the thing. */
  check?(context: { params: Record<string, string>; caller: Caller }): void;
  handle(context: {
    socket: WebSocket;
    params: Record<string, string>;
    caller: Caller;
    client: Client;
    req: IncomingMessage;
  }): void;
}

function matcher(path: string) {
  const pattern = new RegExp(
    `^${path.replaceAll(".", "\\.").replace(/:(\w+)/g, "(?<$1>[A-Za-z0-9_.-]+)")}$`,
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

const PING_MS = 15_000;

/** Pings a socket and drops it when no answer comes. */
export function keepAlive(socket: WebSocket): void {
  let alive = true;
  socket.on("pong", () => (alive = true));
  const ping = setInterval(() => {
    if (!alive) return socket.terminate();
    alive = false;
    socket.ping();
  }, PING_MS);
  socket.on("close", () => clearInterval(ping));
}

/** How long the other side has to say goodbye. */
const GOODBYE_MS = 1000;

/** Closes a socket, also when the other side does not answer. */
export function end(socket: WebSocket, code: number, reason: string) {
  socket.close(code, reason);
  setTimeout(() => socket.terminate(), GOODBYE_MS).unref();
}

/** Answers every WebSocket request. Gives a function that ends them all. */
export function serveSockets(
  server: Server,
  routes: SocketRoute[],
  rules: Rules,
  gate: Gate,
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
    const accept = () => {
      const { pathname } = new URL(req.url ?? "/", "http://localhost");
      for (const { route, rule, match, wss } of ready) {
        const found = match(pathname);
        if (!found) continue;
        gate.assertOwnPage(req);
        const params: Record<string, string> = { ...found.groups };
        const caller =
          rule.access === "guest"
            ? gate.identifyGuest(req, params.share ?? "")
            : gate.identify(req);
        assertAccess(rule, caller);
        route.check?.({ params, caller });
        socket.off("error", drop);
        wss.handleUpgrade(req, socket, head, (ws) => {
          ws.on("error", (error) =>
            log.warn("a socket broke", { path: route.path, error }),
          );
          const stop = gate.watch(caller, () =>
            end(ws, 1008, "Your access ended"),
          );
          ws.on("close", stop);
          route.handle({
            socket: ws,
            params,
            caller,
            client: gate.client(req),
            req,
          });
        });
        return;
      }
      throw new Problem("not_found", "There is no such socket");
    };
    try {
      accept();
    } catch (error) {
      if (!(error instanceof Problem)) log.error("a socket failed", { error });
      refuse(
        socket,
        error instanceof Problem
          ? error
          : new Problem("internal", "Something went wrong on the server"),
      );
    }
  });

  return () => {
    const clients = ready.flatMap(({ wss }) => [...wss.clients]);
    for (const client of clients) end(client, 1001, "The server stops");
  };
}
