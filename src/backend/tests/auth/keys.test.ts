import { once } from "node:events";
import { afterEach, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { serveSockets } from "../../http/sockets.ts";
import { refusal, testServer } from "../lib/server.ts";

afterEach(() => void vi.useRealTimers());

/** No real socket is open to users yet, so this one stands in for them. */
async function serverWithSocket() {
  const server = await testServer({ dev: false });
  const { createServer } = await import("node:http");
  const http = createServer();
  const close = serveSockets(
    http,
    [
      {
        method: "WS",
        path: "/ws/v1/test",
        maxMessage: 100,
        handle: ({ socket, caller }) =>
          socket.send(caller.kind === "user" ? caller.role : caller.kind),
      },
    ],
    { "WS /ws/v1/test": { access: "member" } },
    server.services.gate,
  );
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  const { port } = http.address() as { port: number };
  return {
    ...server,
    socketUrl: `ws://127.0.0.1:${port}/ws/v1/test`,
    done: () => {
      close();
      http.close();
    },
  };
}

it("works on routes and sockets until it is deleted", async () => {
  const { ask, account, socketUrl, done } = await serverWithSocket();
  const { headers } = await account("admin");
  const { body } = await ask("POST /keys", {
    headers,
    body: { name: "CI", role: "member" },
  });
  expect(body.secret).toMatch(/^fbk_[\w-]{43}$/);
  const key = { Authorization: `Bearer ${body.secret}` };
  expect((await ask("GET /systems", { headers: key })).status).toBe(200);
  // The role of the key counts, not the one of its owner.
  expect((await ask("GET /users", { headers: key })).status).toBe(403);
  expect((await ask("GET /auth", { headers: key })).body.me).toMatchObject({
    role: "member",
    via: "key",
    user: { role: "admin" },
  });

  const socket = new WebSocket(socketUrl, { headers: key });
  const [role] = await once(socket, "message");
  expect(role.toString()).toBe("member");

  const list = await ask("GET /keys", { headers });
  expect(list.body.items[0]).toMatchObject({
    name: "CI",
    lastUsedAt: expect.any(String),
  });
  expect(JSON.stringify(list.body)).not.toContain(body.secret.slice(4));

  const closed = once(socket, "close");
  expect((await ask(`DELETE /keys/${body.key.id}`, { headers })).status).toBe(
    204,
  );
  expect((await closed)[0]).toBe(1008);
  expect((await ask("GET /systems", { headers: key })).status).toBe(401);
  expect(await refusal(socketUrl, key)).toBe(401);
  done();
});

it("ends open sockets when a session ends or a role changes", async () => {
  const { account, services, socketUrl, done } = await serverWithSocket();
  const ada = await account("member", "ada");
  const other = ada.signIn();
  const first = new WebSocket(socketUrl, { headers: ada.headers });
  const second = new WebSocket(socketUrl, { headers: other.headers });
  await Promise.all([once(first, "message"), once(second, "message")]);
  const firstClosed = once(first, "close");
  services.sessions.end(ada.user.id, ada.sessionId);
  await firstClosed;
  expect(second.readyState).toBe(WebSocket.OPEN);

  const secondClosed = once(second, "close");
  services.users.change(ada.user.id, { role: "viewer" });
  services.gate.lookAgain();
  await secondClosed;
  expect(await refusal(socketUrl, other.headers)).toBe(403);
  done();
});

it("never has more than its owner", async () => {
  const { ask, account, services } = await testServer({ dev: false });
  const member = await account("member");
  const above = await ask("POST /keys", {
    headers: member.headers,
    body: { name: "x", role: "admin" },
  });
  expect(above.status).toBe(403);

  await account("admin");
  const other = await account("admin", "other");
  const users = async () =>
    (await ask("GET /users", { headers: other.key.headers })).status;
  expect(await users()).toBe(200);
  services.users.change(other.user.id, { role: "viewer" });
  expect(await users()).toBe(403);
  services.users.change(other.user.id, { disabled: true });
  expect(await users()).toBe(401);
});

it("can expire and be bound to addresses", async () => {
  const { ask, account } = await testServer({ dev: false });
  const { headers } = await account("viewer");
  const make = (more: object) =>
    ask("POST /keys", {
      headers,
      body: { name: "x", role: "viewer", ...more },
    });
  const use = async (secret: string) =>
    (
      await ask("GET /systems", {
        headers: { Authorization: `Bearer ${secret}` },
      })
    ).status;
  const here = await make({ addresses: ["10.0.0.0/8", "127.0.0.1"] });
  expect(await use(here.body.secret)).toBe(200);
  const away = await make({ addresses: ["10.0.0.0/8"] });
  expect(await use(away.body.secret)).toBe(401);
  expect((await make({ addresses: ["everywhere"] })).status).toBe(400);
  expect((await make({ expiresAt: "2020-01-01T00:00:00Z" })).status).toBe(400);

  const expiresAt = new Date(Date.now() + 60_000).toISOString();
  const short = await make({ expiresAt });
  expect(await use(short.body.secret)).toBe(200);
  vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 61_000 });
  expect(await use(short.body.secret)).toBe(401);
});

it("belongs to one person", async () => {
  const { ask, account } = await testServer({ dev: false });
  const [ada, eve, admin] = [
    await account("member", "ada"),
    await account("member", "eve"),
    await account("admin"),
  ];
  const list = `GET /keys?user=${ada.user.id}`;
  expect((await ask(list, { headers: eve.headers })).status).toBe(403);
  expect((await ask(list, { headers: admin.headers })).body.items).toHaveLength(
    1,
  );
  const remove = `DELETE /keys/${ada.key.id}`;
  expect((await ask(remove, { headers: eve.headers })).status).toBe(404);
  expect((await ask(remove, { headers: admin.headers })).status).toBe(204);
});

it("does not fall back to the cookie with a wrong key", async () => {
  const { ask, account } = await testServer({ dev: false });
  const { headers } = await account("admin");
  const answer = await ask("GET /systems", {
    headers: { ...headers, Authorization: "Bearer fbk_wrong" },
  });
  expect(answer.status).toBe(401);
});
