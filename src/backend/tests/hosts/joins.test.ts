import { execFileSync } from "node:child_process";
import { generateKeyPairSync, sign } from "node:crypto";
import fs from "node:fs";
import { createServer } from "node:https";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { version } from "../../config.ts";
import { fingerprintOf } from "../../hosts/joins.ts";
import { signedText } from "../../hosts/sessions.ts";
import { debian, person, playHost } from "../lib/machines.ts";
import {
  addHost,
  refusal,
  testHost,
  testServer,
  type TestServer,
} from "../lib/server.ts";

function newKey() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return { publicKey: publicKey.export({ format: "jwk" }).x, privateKey };
}

/** What a host calls, without any sign in. */
async function call(server: TestServer, name: string, body: object) {
  const response = await fetch(`${server.url}/host/v1/${name}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const answer = (await response.json()) as Record<string, string>;
  return { status: response.status, body: answer };
}

const ask = { name: "Garage", server: "https://127.0.0.1:9" };

describe("a join code", () => {
  it("lets one host in, once", async () => {
    const server = await testServer();
    const me = person(server);
    const join = await me.must("POST /host-joins", ask);
    expect(join).toMatchObject({ name: "Garage", certificate: "unknown" });
    expect(join.command).toContain(`-e FRESHBOOT_JOIN_CODE=${join.code}`);
    expect(join.command).toContain("freshboot:test");
    expect(join.compose).toContain(`FRESHBOOT_JOIN_CODE: "${join.code}"`);
    const { items } = await me.must("GET /host-joins");
    expect(items).toMatchObject([{ id: join.id, name: "Garage" }]);
    expect(JSON.stringify(items)).not.toContain(join.code);

    const { publicKey } = newKey();
    const body = { code: join.code, publicKey };
    const first = await call(server, "join", body);
    expect(first).toEqual({ status: 200, body: { host: join.id } });
    // The answer may have been lost on the way.
    expect(await call(server, "join", body)).toEqual(first);
    const other = { code: join.code, publicKey: newKey().publicKey };
    expect(await call(server, "join", other)).toMatchObject({
      status: 422,
      body: { error: { code: "join_refused" } },
    });
    expect((await me.must("GET /host-joins")).items).toEqual([]);
    expect(await me.must(`GET /hosts/${join.id}`)).toMatchObject({
      name: "Garage",
      state: "never_connected",
      joinedFrom: "127.0.0.1",
    });
    const audit = await me.must("GET /audit?limit=3");
    expect(audit.items).toMatchObject([
      { action: "host.joined", ok: false, address: "127.0.0.1" },
      { action: "host.joined", ok: true, address: "127.0.0.1" },
      { action: "host.join_created" },
    ]);
    expect(JSON.stringify(audit)).not.toContain(join.code);

    // Not even the host it was made for gets in with it once it was removed.
    await me.must(`DELETE /hosts/${join.id}`);
    expect((await call(server, "join", body)).status).toBe(422);
  });

  it("stops working when it is old, cancelled or made up", async () => {
    const server = await testServer();
    const me = person(server);
    const { publicKey } = newKey();
    const use = async (code: string) =>
      (await call(server, "join", { code, publicKey })).status;
    expect(await use("a".repeat(43))).toBe(422);
    expect(await use("short")).toBe(400);
    const { code, id } = await me.must("POST /host-joins", ask);
    await me.must(`DELETE /host-joins/${id}`);
    expect(await use(code)).toBe(422);
    expect((await me.ask(`DELETE /host-joins/${id}`)).status).toBe(404);

    const late = await me.must("POST /host-joins", ask);
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 61 * 60_000 });
    onTestFinished(() => void vi.useRealTimers());
    expect(await use(late.code)).toBe(422);
    expect((await me.must("GET /host-joins")).items).toEqual([]);
  });

  it("is not made for plain HTTP or a strange address by accident", async () => {
    const me = person(await testServer());
    const make = (server: string, more = {}) =>
      me.ask("POST /host-joins", { name: "Garage", server, ...more });
    const plain = "http://192.0.2.1:8400";
    expect((await make(plain)).status).toBe(400);
    const { body } = await make(plain, { allowHttp: true });
    expect(body.certificate).toBe("none");
    expect(body.command).toContain("FRESHBOOT_ALLOW_HTTP=true");
    for (const server of [
      "https://a.example.com/$(reboot)",
      'https://a.example.com"',
      "https://a.example.com:99999",
      "https://a b",
      "ftp://a.example.com",
    ]) {
      expect((await make(server)).status, server).toBe(400);
    }
  });

  it("pins a certificate nobody trusts", async () => {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), "freshboot-tls-"));
    const [key, cert] = [`${folder}/key.pem`, `${folder}/cert.pem`];
    execFileSync(
      "openssl",
      // prettier-ignore
      ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256",
       "-nodes", "-days", "2", "-subj", "/CN=freshboot",
       "-keyout", key, "-out", cert],
      { stdio: "ignore" },
    );
    const options = { key: fs.readFileSync(key), cert: fs.readFileSync(cert) };
    const front = createServer(options).listen(0, "127.0.0.1");
    onTestFinished(() => {
      front.close();
      fs.rmSync(folder, { recursive: true });
    });
    await new Promise((done) => front.once("listening", done));
    const { port } = front.address() as AddressInfo;
    const der = execFileSync("openssl", [
      ...["x509", "-in", cert, "-outform", "DER"],
    ]);
    const me = person(await testServer());
    const join = await me.must("POST /host-joins", {
      name: "Garage",
      server: `https://127.0.0.1:${port}/`,
    });
    expect(join).toMatchObject({
      server: `https://127.0.0.1:${port}`,
      certificate: "pinned",
      fingerprint: fingerprintOf(der),
    });
    expect(join.command).toContain(
      `FRESHBOOT_SERVER_FINGERPRINT=${join.fingerprint}`,
    );
  });
});

describe("the key of a host", () => {
  it("gives a session for a new challenge only", async () => {
    const server = await testServer();
    const { host, privateKey } = addHost(server);
    const challenge = async (of = host.id) =>
      (await call(server, "challenge", { host: of })).body.challenge ?? "";
    const signed = (text: string, key = privateKey) =>
      sign(null, Buffer.from(text), key).toString("base64url");
    const start = (challenge: string, signature: string, of = host.id) =>
      call(server, "session", { host: of, challenge, signature });

    const one = await challenge();
    const signature = signed(signedText(host.id, one));
    const good = await start(one, signature);
    expect(good.status).toBe(200);
    const Authorization = `Bearer ${good.body.token}`;
    await testHost(server, { token: good.body.token ?? "" });
    expect(host.connected).toBe(true);
    // Only for hosts.
    const { status } = await server.ask("GET /hosts", {
      headers: { Authorization },
    });
    expect(status).not.toBe(500);

    expect((await start(one, signature)).status).toBe(401);
    const two = await challenge();
    expect(
      (await start(two, signed(signedText(host.id, two), newKey().privateKey)))
        .status,
    ).toBe(401);
    // One that failed can't be tried again.
    expect((await start(two, signed(signedText(host.id, two)))).status).toBe(
      401,
    );
    const three = await challenge("h_nobody");
    expect(
      (await start(three, signed(signedText(host.id, three)))).status,
    ).toBe(401);
    const four = await challenge("builtin");
    const asBuiltin = signed(signedText("builtin", four));
    expect((await start(four, asBuiltin, "builtin")).status).toBe(401);
  });

  it("does nothing any more once the host was removed", async () => {
    const server = await testServer();
    const { host, privateKey, token } = addHost(server);
    const live = await testHost(server, { token });
    const closed = new Promise((done) => live.socket.once("close", done));
    await person(server).must(`DELETE /hosts/${host.id}`);
    await closed;
    const headers = { Authorization: `Bearer ${token}` };
    expect(await refusal(`${server.ws}/host/v1/control`, headers)).toBe(401);
    const { challenge } = (await call(server, "challenge", { host: host.id }))
      .body;
    const text = Buffer.from(signedText(host.id, challenge ?? ""));
    const signature = sign(null, text, privateKey).toString("base64url");
    const body = { host: host.id, challenge, signature };
    expect((await call(server, "session", body)).status).toBe(401);
  });

  it("is all the server stores", async () => {
    const server = await testServer();
    const { token, code } = addHost(server);
    await server.close();
    for (const name of fs.readdirSync(server.dataDir, { recursive: true })) {
      const file = path.join(server.dataDir, String(name));
      if (!fs.statSync(file).isFile()) continue;
      const content = fs.readFileSync(file);
      expect(content.includes(token), file).toBe(false);
      expect(content.includes(code), file).toBe(false);
    }
  });
});

describe("a host of another version", () => {
  const cases = [
    [{ protocol: 9, oldest: 1, version: "99.0.0" }, "server", false],
    [{ protocol: 1, oldest: 1, version: "0.0.1" }, "host", false],
    [{ protocol: 9, oldest: 9, version: "99.0.0" }, "server", true],
  ] as const;
  it.each(cases)("says which side is old: %o", async (hello, of, needed) => {
    const server = await testServer();
    const me = person(server);
    const { token, host } = addHost(server);
    const other = playHost({ token, hello });
    await other.connect(server, [], !needed);
    await expect
      .poll(() => me.must(`GET /hosts/${host.id}`))
      .toMatchObject({ state: "connected", update: { of, needed } });
    if (needed) {
      // Not even its systems are asked for.
      expect((await me.must("GET /systems")).items).toEqual([]);
      return;
    }
    const machine = (await me.open()).machines[0]?.id ?? "";
    await expect.poll(() => me.state(machine)).toBe("ready");
    expect(other.machines.size).toBe(1);
  });

  it("is fine when they are the same", async () => {
    const server = await testServer();
    const host = playHost({ hello: { version } });
    await host.connect(server);
    expect(server.services.hosts.get("builtin").toJSON().update).toBeNull();
  });
});

describe("a server without a host of its own", () => {
  it("works with one extra host", async () => {
    const server = await testServer({ builtinHost: false });
    const me = person(server);
    expect((await me.must("GET /hosts")).items).toEqual([]);
    const headers = { Authorization: `Bearer ${server.services.hostToken}` };
    expect(await refusal(`${server.ws}/host/v1/control`, headers)).toBe(401);
    const host = playHost({ token: addHost(server).token });
    await host.connect(server);
    const test = await me.open();
    await expect.poll(() => me.state(test.machines[0]?.id ?? "")).toBe("ready");
  });

  it("closes what ran on the host it no longer has", async () => {
    const server = await testServer();
    const me = person(server);
    await playHost().connect(server);
    const id = (await me.open()).machines[0]?.id ?? "";
    await expect.poll(() => me.state(id)).toBe("ready");
    await server.close();
    const { dataDir } = server;
    const again = await testServer({ dataDir, builtinHost: false });
    expect(await person(again).machine(id)).toMatchObject({
      state: { state: "closed" },
      failure: { code: "missing" },
    });
    expect((await person(again).must("GET /hosts")).items).toEqual([]);
  });
});

describe("a host that lies", () => {
  /** A machine on the first host, and a second host that wants it. */
  async function two() {
    const server = await testServer();
    const me = person(server);
    const good = playHost();
    await good.connect(server);
    const { id: test, machines } = await me.open();
    const id = machines[0]?.id ?? "";
    await expect.poll(() => me.state(id)).toBe("ready");
    const { token, host } = addHost(server);
    const bad = playHost({ token, systems: [] });
    await bad.connect(server);
    return { server, me, good, bad, test, id, host };
  }

  it("says nothing about the machines of others", async () => {
    const { me, good, bad, test, id, host } = await two();
    bad.machines.set(id, { run: 1, states: [] });
    bad.say(id, { state: "closing", reason: "idle" });
    bad.say(id, { state: "closed" });
    bad.event("machine.progress", { machine: id, run: 1, step: "copying" });
    bad.event("machine.closing_soon", {
      machine: id,
      run: 1,
      reason: "idle",
      closesAt: new Date().toISOString(),
    });
    bad.keep(id, "screenshot", Buffer.from("not from there"));
    bad.record(id);
    // Whatever comes after them was read after them.
    bad.event("host.health", {
      memoryFreeMb: 77,
      diskFreeMb: 1,
      cpuPercent: 1,
      machines: 1,
    });
    await expect
      .poll(() => me.must(`GET /hosts/${host.id}`))
      .toMatchObject({ health: { memoryFreeMb: 77 } });
    expect(await me.machine(id)).toMatchObject({
      host: { id: "builtin" },
      state: { state: "ready", run: 1 },
    });
    const { items } = await me.must(`GET /tests/${test}/artifacts`);
    expect(items).toEqual([]);

    // Not even when it asks for the same file by the name another host gave.
    const mine = good.keep(id, "screenshot", Buffer.from("a picture"));
    await expect
      .poll(
        async () => (await me.must(`GET /tests/${test}/artifacts`)).items[0],
      )
      .toMatchObject({ state: "complete" });
    bad.event("artifact.dropped", { artifact: mine.id });
    bad.event("artifact.ready", {
      artifact: { ...mine, sha256: "0".repeat(64) },
    });
    const after = await me.must(`GET /tests/${test}/artifacts`);
    expect(after.items).toHaveLength(1);
  });

  it("gets no stream another host was asked for", async () => {
    const { server, bad, me, id } = await two();
    const { services, ws } = server;
    const asked = Promise.withResolvers<string>();
    const good = services.hosts.get("builtin");
    const request = vi.spyOn(good, "request");
    request.mockImplementation((_, params) => {
      asked.resolve((params as { token: string }).token);
      return new Promise(() => {});
    });
    const target = { kind: "artifact", artifact: "a_1", offset: 0 } as const;
    const stream = services.streams.open(good, target);
    const Authorization = `Bearer ${bad.token}`;
    const { WebSocket } = await import("ws");
    const url = `${ws}/host/v1/stream/${await asked.promise}`;
    const socket = new WebSocket(url, { headers: { Authorization } });
    const code = await new Promise((done) => socket.once("close", done));
    expect(code).toBe(1008);
    // It still waits for the right one.
    const own = { Authorization: `Bearer ${services.hostToken}` };
    const right = new WebSocket(url, { headers: own });
    (await stream).terminate();
    right.on("error", () => {});
    request.mockRestore();
    expect(await me.state(id)).toBe("ready");
  });

  it("can't flood the list of systems", async () => {
    const { server, bad, host } = await two();
    for (let i = 0; i < 250; i++) {
      const system = { ...debian, id: `system-${i}` };
      bad.event("systems.changed", { system });
    }
    bad.event("host.health", {
      memoryFreeMb: 78,
      diskFreeMb: 1,
      cpuPercent: 1,
      machines: 1,
    });
    const show = () => server.services.hosts.get(host.id).toJSON();
    await expect.poll(() => show().health?.memoryFreeMb).toBe(78);
    expect(show().systems).toHaveLength(200);
  });
});

it("opens a test on the host somebody chose", async () => {
  const server = await testServer();
  const me = person(server);
  const first = playHost();
  await first.connect(server);
  const { host, token } = addHost(server);
  const second = playHost({ token });
  await second.connect(server);
  const test = await me.open(2, { host: host.id });
  await expect.poll(() => second.machines.size).toBe(2);
  expect(first.machines.size).toBe(0);
  expect(test.setup.host).toBe(host.id);
  expect(
    (
      await me.ask("POST /tests", {
        name: "A test",
        systems: [{ system: "debian-13" }],
        host: "h_nobody",
      })
    ).status,
  ).toBe(404);

  // It waits for that one, also when another is free.
  await me.must(`PATCH /hosts/${host.id}`, { maxMachines: 2 });
  const more = await me.open(1, { host: host.id });
  const id = more.machines[0]?.id ?? "";
  expect((await me.machine(id)).state).toMatchObject({
    state: "queued",
    reason: "no_room",
    message: "Second is full",
  });
  await me.must(`PATCH /hosts/${host.id}`, { enabled: false });
  await expect
    .poll(async () => (await me.machine(id)).state)
    .toMatchObject({ message: "Second is turned off" });
  await me.must(`PATCH /hosts/${host.id}`, { enabled: true });

  // Removing with close ends what is open there and what waited goes on.
  expect((await me.ask(`DELETE /hosts/${host.id}`)).status).toBe(409);
  await me.must(`DELETE /hosts/${host.id}?close=true`);
  expect(await me.state(test.machines[0]?.id ?? "")).toBe("closed");
  await expect.poll(() => me.state(id)).toBe("ready");
  expect(first.machines.size).toBe(1);
  const again = await me.must(`POST /tests/${test.id}/run-again`);
  expect(again.setup.host).toBeUndefined();
});
