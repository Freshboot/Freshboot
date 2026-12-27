import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { onTestFinished } from "vitest";
import { WebSocket } from "ws";
import {
  Envelope,
  type HostEvent,
  type HostEventData,
} from "../../../types/host-protocol.ts";
import { startServer } from "../../server.ts";

/** A real server on a free port with an empty data folder. */
export async function testServer({ dev = true } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "freshboot-"));
  const server = await startServer({
    port: 0,
    bind: "127.0.0.1",
    dataDir,
    dev,
  });
  onTestFinished(async () => {
    await server.close();
    fs.rmSync(dataDir, { recursive: true });
  });
  return {
    ...server,
    dataDir,
    url: `http://127.0.0.1:${server.port}`,
    ws: `ws://127.0.0.1:${server.port}`,
  };
}

export type TestServer = Awaited<ReturnType<typeof testServer>>;

const helloParams = JSON.parse(
  fs.readFileSync(
    new URL("../../../../protocol/examples/hello.json", import.meta.url),
    "utf8",
  ),
).request.params;

/** Plays a host that answers what the test tells it to. */
export async function testHost(
  server: TestServer,
  options: {
    unfinished?: string[];
    answers?: Record<string, (params: never, id: string) => unknown>;
  } = {},
) {
  const answers: Record<string, (params: never, id: string) => unknown> = {
    "systems.list": () => ({ systems: [] }),
    ...options.answers,
  };
  const headers = { Authorization: `Bearer ${server.services.hostToken}` };
  const socket = new WebSocket(`${server.ws}/host/v1/control`, { headers });
  const sent: Extract<Envelope, { type: "request" }>[] = [];
  const welcome = Promise.withResolvers<unknown>();
  const send = (message: object) => socket.send(JSON.stringify(message));
  socket.on("message", (data) => {
    const message = Envelope.parse(JSON.parse(data.toString()));
    if (message.type === "response") return welcome.resolve(message);
    if (message.type !== "request") return;
    sent.push(message);
    const answer = answers[message.method]?.(
      message.params as never,
      message.id,
    );
    if (answer) send({ type: "response", id: message.id, result: answer });
  });
  await new Promise((resolve, reject) => {
    socket.once("open", resolve);
    socket.once("error", reject);
  });
  send({
    type: "request",
    id: "h_1",
    method: "hello",
    params: { ...helloParams, unfinished: options.unfinished ?? [] },
  });
  return {
    socket,
    headers,
    /** Requests from the server. */
    sent,
    welcome: await welcome.promise,
    send,
    event: <E extends HostEvent>(event: E, data: HostEventData<E>) =>
      send({ type: "event", event, data }),
  };
}

/** What the server answers to a WebSocket request it does not take. */
export function refusal(url: string, headers: Record<string, string> = {}) {
  const { promise, resolve, reject } = Promise.withResolvers<number>();
  const socket = new WebSocket(url, { headers });
  socket.once("unexpected-response", (request, response) => {
    resolve(response.statusCode ?? 0);
    request.destroy();
  });
  socket.once("open", () => {
    socket.close();
    reject(new Error("the socket opened"));
  });
  socket.on("error", () => {});
  return promise;
}
