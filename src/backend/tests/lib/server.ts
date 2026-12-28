import { generateKeyPairSync, sign } from "node:crypto";
import { once } from "node:events";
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
import type { Role } from "../../../types/accounts.ts";
import { KEY_PREFIX } from "../../auth/keys.ts";
import type { Gate } from "../../auth/gate.ts";
import { hashPassword } from "../../auth/passwords.ts";
import { signedText } from "../../hosts/sessions.ts";
import { Problem } from "../../http/errors.ts";
import { startServer } from "../../server.ts";

/** For tests of the HTTP parts alone. Nobody is signed in. */
export const openGate: Gate = {
  client: () => ({ address: "127.0.0.1", https: false, host: undefined }),
  assertOwnPage: () => {},
  identify: () => ({ kind: "nobody" }),
  identifyGuest: () => ({ kind: "nobody" }),
  watch: () => () => {},
  lookAgain: () => {},
  close: () => {},
};

export const PASSWORD = "correct horse battery";
let passwordHash: Promise<string> | undefined;

/** A real server on a free port, with an empty data folder unless it gets one. */
export async function testServer({
  dev = true,
  builtinHost = true,
  trustProxy = [] as string[],
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "freshboot-")),
  // Nothing listens there, so no test ever asks the real GitHub.
  githubApi = "http://127.0.0.1:9",
  /** A folder with the command line tool. */
  downloads = undefined as string | undefined,
} = {}) {
  const server = await startServer({
    port: 0,
    bind: "127.0.0.1",
    dataDir,
    trustProxy,
    dev,
    builtinHost,
    image: "freshboot:test",
    githubApi,
    ...(downloads !== undefined && { downloads }),
  });
  onTestFinished(async () => {
    await server.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  const url = `http://127.0.0.1:${server.port}`;
  const { users, sessions, keys } = server.services;

  /** Sends JSON and reads the answer. */
  async function ask(
    route: string,
    options: { body?: unknown; headers?: Record<string, string> } = {},
  ) {
    const [method, path] = route.split(" ");
    const response = await fetch(`${url}/api/v1${path}`, {
      method,
      headers: { "Content-Type": "application/json", ...options.headers },
      body: options.body === undefined ? null : JSON.stringify(options.body),
    });
    const text = await response.text();
    return {
      status: response.status,
      headers: response.headers,
      cookie: response.headers.get("set-cookie")?.split(";")[0] ?? "",
      body: text ? JSON.parse(text) : null,
    };
  }

  /** An account that is signed in and has an API key of its role. */
  async function account(role: Role, username: string = role) {
    passwordHash ??= hashPassword(PASSWORD);
    const user = users.create({
      username,
      email: null,
      role,
      passwordHash: await passwordHash,
    });
    const signIn = () => {
      const client = { address: "127.0.0.1", https: false, host: undefined };
      const session = sessions.create(user.id, client, "a test");
      return {
        sessionId: session.id,
        headers: { Cookie: `freshboot_session=${session.token}` },
      };
    };
    const { key, secret } = keys.create(user, {
      name: "a test",
      role,
      expiresAt: null,
      addresses: [],
    });
    if (!secret.startsWith(KEY_PREFIX)) throw new Error("not a key");
    return {
      user,
      signIn,
      ...signIn(),
      key: { ...key, headers: { Authorization: `Bearer ${secret}` } },
    };
  }

  return {
    ...server,
    dataDir,
    url,
    ws: `ws://127.0.0.1:${server.port}`,
    ask,
    account,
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
    /** Nothing means no answer, and a Problem is one too. */
    answers?: Record<string, (params: never, id: string) => unknown>;
    hello?: object;
    token?: string;
    /** The address a trusted proxy says it comes from. */
    from?: string;
    /** False when the test wants to see what happens before that. */
    settle?: boolean;
  } = {},
) {
  const { hosts, hostToken } = server.services;
  const answers: Record<string, (params: never, id: string) => unknown> = {
    "systems.list": () => ({ systems: [] }),
    "machine.list": () => ({ machines: [] }),
    "artifact.list": () => ({ artifacts: [] }),
    ...options.answers,
  };
  const headers = {
    Authorization: `Bearer ${options.token ?? hostToken}`,
    ...(options.from && { "X-Forwarded-For": options.from }),
  };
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
    if (answer instanceof Problem) {
      send({ type: "response", id: message.id, error: answer.body });
    } else if (answer) {
      send({ type: "response", id: message.id, result: answer });
    }
  });
  await new Promise((resolve, reject) => {
    socket.once("open", resolve);
    socket.once("error", reject);
  });
  const settled = options.settle === false || once(hosts.news, "settled");
  send({
    type: "request",
    id: "h_1",
    method: "hello",
    params: {
      ...helloParams,
      // An old time would look like a clock that is wrong.
      time: new Date().toISOString(),
      ...options.hello,
      unfinished: options.unfinished ?? [],
    },
  });
  const answered = await welcome.promise;
  await settled;
  return {
    socket,
    headers,
    /** Requests from the server. */
    sent,
    welcome: answered,
    send,
    event: <E extends HostEvent>(event: E, data: HostEventData<E>) =>
      send({ type: "event", event, data }),
  };
}

/** Lets an extra host in the way a real one does it. */
export function addHost(server: TestServer, name = "Second") {
  const { hostSessions, joins } = server.services;
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const key = publicKey.export({ format: "jwk" }).x ?? "";
  const { code } = joins.create(name, "https://freshboot.example.com");
  const { host } = joins.use(code, key, "192.0.2.7");
  const challenge = hostSessions.challenge(host.id);
  const signature = sign(
    null,
    Buffer.from(signedText(host.id, challenge)),
    privateKey,
  ).toString("base64url");
  const { token } = hostSessions.start(host.id, challenge, signature);
  return { host, token, code, key, privateKey };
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
