import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { openSecretFile } from "../../crypto/tokens.ts";
import { testHost, testServer } from "../lib/server.ts";

const health = {
  memoryFreeMb: 100,
  diskFreeMb: 200,
  cpuPercent: 3,
  machines: 0,
};
const failure = (code: string) => expect.objectContaining({ code });

it("makes the token once and only for this user", async () => {
  const { dataDir, services } = await testServer();
  const file = path.join(dataDir, "keys/host-token");
  expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  expect(openSecretFile(file)).toBe(services.hostToken);
});

it("shows what a host says and that it is gone", async () => {
  const server = await testServer();
  const show = async () => {
    const response = await fetch(`${server.url}/api/v1/hosts`);
    const page = (await response.json()) as { items: unknown[] };
    return page.items[0];
  };
  expect(await show()).toMatchObject({
    id: "builtin",
    state: "never_connected",
    facts: null,
  });
  const host = await testHost(server);
  expect(host.welcome).toMatchObject({
    result: { protocol: 1, host: { id: "builtin", name: "This server" } },
  });
  host.event("host.health", health);
  await expect.poll(show).toMatchObject({
    state: "connected",
    facts: { hostname: "server-1" },
    health,
  });
  host.socket.close();
  await expect.poll(show).toMatchObject({ state: "lost" });
});

it("passes on news and skips what it can not read", async () => {
  const server = await testServer();
  const seen = vi.fn();
  server.services.hosts.news.on("machine.state", (_, state) => seen(state));
  const host = await testHost(server);
  const state = {
    machine: "m_1",
    run: 1,
    at: "2026-12-26T18:00:00Z",
    state: "starting",
  } as const;
  host.send({ type: "event", event: "from.later", data: {} });
  host.send({ type: "event", event: "toString.x", data: {} });
  host.send({
    type: "event",
    event: "machine.state",
    data: { ...state, state: "opened" },
  });
  host.event("machine.state", state);
  await expect.poll(() => seen.mock.calls).toEqual([[state]]);
});

it("drops a host that does not say hello first", async () => {
  const server = await testServer();
  const socket = new WebSocket(`${server.ws}/host/v1/control`, {
    headers: { Authorization: `Bearer ${server.services.hostToken}` },
  });
  socket.on("open", () => socket.send('{"type":"event"}'));
  const code = await new Promise((done) => socket.on("close", done));
  expect(code).toBe(1008);
  expect(server.services.hosts.get("builtin").connected).toBe(false);
});

describe("requests", () => {
  it("get the answer or the host's problem", async () => {
    const server = await testServer();
    const builtin = server.services.hosts.get("builtin");
    await expect(builtin.request("systems.list", {})).rejects.toEqual(
      failure("host_lost"),
    );
    const host = await testHost(server, {
      answers: { "machine.wipe": () => ({ run: 2 }) },
    });
    const machine = { machine: "m_1" };
    expect(await builtin.request("machine.wipe", machine)).toEqual({ run: 2 });

    const closing = builtin.request("machine.close", machine);
    await expect.poll(() => host.sent.at(-1)?.method).toBe("machine.close");
    host.send({
      type: "response",
      id: host.sent.at(-1)?.id,
      error: { code: "not_found", message: "No such machine" },
    });
    await expect(closing).rejects.toEqual(failure("not_found"));
  });

  it("fail when the answer is wrong or late", async () => {
    const server = await testServer();
    const builtin = server.services.hosts.get("builtin");
    await testHost(server, {
      answers: { "machine.wipe": () => ({ run: "two" }) },
    });
    const machine = { machine: "m_1" };
    await expect(builtin.request("machine.wipe", machine)).rejects.toEqual(
      failure("internal"),
    );
    await expect(
      builtin.request("machine.close", machine, { timeoutMs: 20 }),
    ).rejects.toEqual(failure("timed_out"));
  });

  it("live through a break when the host still works on them", async () => {
    const server = await testServer();
    const builtin = server.services.hosts.get("builtin");
    const first = await testHost(server);
    const kept = builtin.request("machine.wipe", { machine: "m_1" });
    const gone = builtin.request("machine.close", { machine: "m_2" });
    gone.catch(() => {});
    const idOf = (method: string) =>
      first.sent.find((request) => request.method === method)?.id;
    await expect.poll(() => idOf("machine.close")).toBeDefined();
    const id = idOf("machine.wipe") ?? "";
    first.socket.terminate();
    await expect.poll(() => builtin.connected).toBe(false);

    const second = await testHost(server, { unfinished: [id] });
    await expect(gone).rejects.toEqual(failure("host_lost"));
    second.send({ type: "response", id, result: { run: 3 } });
    expect(await kept).toEqual({ run: 3 });
  });
});

it("lets a new connection replace the old one", async () => {
  const server = await testServer();
  const builtin = server.services.hosts.get("builtin");
  const old = await testHost(server);
  const closed = new Promise((done) => old.socket.on("close", done));
  await testHost(server);
  await closed;
  expect(builtin.toJSON().state).toBe("connected");
});

describe("streams", () => {
  it("come back with the token and lose nothing", async () => {
    const server = await testServer();
    const host = await testHost(server, {
      answers: {
        "stream.open": ({ token }: { token: string }) => {
          const socket = new WebSocket(`${server.ws}/host/v1/stream/${token}`, {
            headers: host.headers,
          });
          socket.on("open", () => socket.send(Buffer.from("first")));
          return {};
        },
      },
    });
    const stream = await server.services.streams.open(
      server.services.hosts.get("builtin"),
      { kind: "artifact", artifact: "a_1", offset: 0 },
    );
    await new Promise((done) => setTimeout(done, 50));
    const message = new Promise((done) =>
      stream.once("message", (data) => done(data.toString())),
    );
    stream.resume();
    expect(await message).toBe("first");

    // The token worked once and is gone.
    const token = (host.sent.at(-1)?.params as { token: string }).token;
    const again = new WebSocket(`${server.ws}/host/v1/stream/${token}`, {
      headers: host.headers,
    });
    expect(await new Promise((done) => again.on("close", done))).toBe(1008);
  });

  it("fail with the host's problem", async () => {
    const server = await testServer();
    const builtin = server.services.hosts.get("builtin");
    const target = { kind: "screen", machine: "m_1" } as const;
    await expect(server.services.streams.open(builtin, target)).rejects.toEqual(
      failure("host_lost"),
    );
  });
});
