import { once } from "node:events";
import { expect, it } from "vitest";
import type { Machine, Test } from "../../../types/tests.ts";
import { person, playHost } from "../lib/machines.ts";
import { testServer, type TestServer } from "../lib/server.ts";

async function ready(options: Parameters<typeof playHost>[0] = {}, count = 1) {
  const server = await testServer();
  const host = playHost(options);
  await host.connect(server);
  const me = person(server);
  const test = await me.open(count);
  const ids = test.machines.map(({ id }) => id);
  for (const id of ids) await expect.poll(() => me.state(id)).toBe("ready");
  return { server, host, me, test, ids, id: ids[0] ?? "" };
}

async function lose({ hosts }: TestServer["services"], drop: () => void) {
  const lost = once(hosts.news, "lost");
  drop();
  await lost;
}

/** Starts a server again on the same data. */
async function restart(server: TestServer) {
  await server.close();
  return testServer({ dataDir: server.dataDir });
}

it("goes on when the host is lost in the middle of an install", async () => {
  const { server, host, me, test, id } = await ready({
    answers: { "machine.install": () => undefined },
  });
  const upload = await fetch(`${server.url}/api/v1/uploads?name=app.deb`, {
    method: "POST",
    headers: { "Content-Type": "application/octet-stream" },
    body: "the app",
  });
  const { id: file } = (await upload.json()) as { id: string };
  const { id: operation } = await me.must(
    `POST /machines/${id}/install?wait=0`,
    { file },
  );
  host.say(id, { state: "copying" });
  await expect.poll(() => me.state(id)).toBe("copying");
  await lose(server.services, host.drop);
  expect(await me.state(id)).toBe("lost copying");
  expect((await me.must(`GET /tests/${test.id}`)).state).toBe("problem");
  expect((await me.must(`GET /operations/${operation}`)).state).toBe("running");
  expect(await me.ask(`POST /machines/${id}/wipe`)).toMatchObject({
    status: 502,
    body: { error: { code: "host_lost" } },
  });

  // This happens while nobody listens.
  host.say(id, { state: "installing" });
  host.say(id, { state: "ready" });
  await host.connect(server, [operation]);
  expect(await me.state(id)).toBe("ready");
  host.reply(operation, { result: { exitCode: 0, apps: [] } });
  expect(await me.must(`GET /operations/${operation}?wait=5`)).toMatchObject({
    state: "done",
  });
  const timeline = await me.timeline(test.id);
  expect(timeline.flatMap(({ state }) => (state ? [state.state] : []))).toEqual(
    ["starting", "ready", "copying", "installing", "ready"],
  );
  const lost = timeline.find(({ what }) => what === "lost");
  expect(lost?.endedAt).not.toBeNull();
});

it("says unknown when the host forgot a request", async () => {
  const { server, host, me, id } = await ready({
    answers: { "machine.exec": () => undefined },
  });
  const { body } = await me.ask(`POST /machines/${id}/command?wait=0`, {
    command: "x",
  });
  await lose(server.services, host.drop);
  await host.connect(server);
  expect(await me.must(`GET /operations/${body.id}?wait=5`)).toMatchObject({
    state: "unknown",
    error: { code: "host_lost" },
  });
});

it("ends machines the host came back without", async () => {
  const { server, host, me, test, ids } = await ready({}, 2);
  const [gone = "", closed = ""] = ids;
  await lose(server.services, host.drop);
  await me.must(`POST /machines/${closed}/close`);
  expect(await me.machine(closed)).toMatchObject({
    closeAsked: true,
    endedAt: null,
  });
  host.machines.clear();
  await host.connect(server);
  expect(await me.state(gone)).toBe("closed");
  expect((await me.machine(gone)).failure?.code).toBe("missing");
  expect(await me.state(closed)).toBe("closed");
  expect((await me.machine(closed)).failure).toBeNull();
  const missing = (await me.timeline(test.id)).filter(
    ({ what }) => what === "missing",
  );
  expect(missing.map(({ machine }) => machine)).toEqual([gone]);
});

it("closes on a host that is back what was closed or deleted", async () => {
  const { server, host, me, test, id } = await ready();
  const other = await me.open();
  await expect.poll(() => host.machines.size).toBe(2);
  await lose(server.services, host.drop);
  await me.must(`POST /machines/${id}/close`);
  await me.must(`DELETE /tests/${other.id}`);
  expect((await me.must(`GET /tests/${test.id}`)).state).toBe("problem");
  await host.connect(server);
  await expect.poll(() => host.machines.size).toBe(0);
  await expect.poll(() => me.state(id)).toBe("closed");
});

it("keeps machines and operations over a restart of the server", async () => {
  const before = await ready(
    { answers: { "machine.exec": () => undefined } },
    2,
  );
  const [id = "", wiped = ""] = before.ids;
  const { body } = await before.me.ask(`POST /machines/${id}/command?wait=0`, {
    command: "long",
  });
  const { closesAt } = await before.me.machine(id);
  const server = await restart(before.server);
  const { host } = before;
  const me = person(server);
  expect(await me.state(id)).toBe("lost ready");
  expect((await me.must(`GET /operations/${body.id}`)).state).toBe("running");

  host.stop(wiped);
  host.machines.set(wiped, { run: 2, states: [] });
  host.say(wiped, { state: "starting" });
  host.say(id, { state: "opening" });
  await host.connect(server, [body.id]);
  expect(await me.state(id)).toBe("opening");
  expect(await me.machine(id)).toMatchObject({ closesAt, closeAsked: false });
  expect((await me.machine(wiped)).state).toMatchObject({
    state: "starting",
    run: 2,
  });
  const result = { exitCode: 3, stdout: "", stderr: "", truncated: false };
  host.reply(body.id, { result });
  expect(await me.must(`GET /operations/${body.id}?wait=5`)).toMatchObject({
    state: "done",
    result,
  });
  await me.must(`POST /machines/${id}/close`);
  await expect.poll(() => me.state(id)).toBe("closed");
});

it("opens again what never reached the host", async () => {
  const before = await testServer();
  const deaf = playHost({ answers: { "machine.open": () => undefined } });
  await deaf.connect(before);
  const test: Test = await person(before).open();
  const id = test.machines[0]?.id ?? "";
  await expect.poll(() => deaf.sent("machine.open").length).toBe(1);
  const server = await restart(before);
  const host = playHost();
  await host.connect(server);
  await expect.poll(() => person(server).state(id)).toBe("ready");
});

it("takes news before the list in the right order", async () => {
  const { server, host, me, id, test } = await ready();
  await lose(server.services, host.drop);
  host.say(id, { state: "opening" });
  const list = server.services.hosts.news;
  const settled = once(list, "settled");
  await host.connect(server, [], false);
  host.say(id, { state: "unverified", message: "Nobody knows" });
  await settled;
  await expect.poll(() => me.state(id)).toBe("unverified");
  const states = (await me.timeline(test.id)).flatMap(({ state }) =>
    state ? [state.state] : [],
  );
  expect(states).toEqual(["starting", "ready", "opening", "unverified"]);
});

it("ignores news about an old copy and what a host may not say", async () => {
  const { host, me, id } = await ready();
  await me.must(`POST /machines/${id}/wipe`);
  await expect.poll(async () => (await me.machine(id)).state.run).toBe(2);
  const at = new Date().toISOString();
  host.event("machine.state", { machine: id, run: 1, at, state: "installing" });
  host.event("machine.state", {
    machine: id,
    run: 2,
    at,
    state: "queued",
    place: 1,
    reason: "no_room",
    message: "",
  });
  host.event("machine.progress", { machine: id, run: 1, step: "copying" });
  host.event("machine.progress", { machine: id, run: 2, step: "installing" });
  const progress = async () => (await me.machine(id)).progress;
  await expect.poll(progress).toEqual({ step: "installing" });
  expect(await me.state(id)).toBe("ready");
});

it("does not let one host speak for the machines of another", async () => {
  const { server, me, id } = await ready();
  const { token } = server.services.hosts.create("Second");
  const other = playHost({ token });
  await other.connect(server);
  other.machines.set(id, { run: 5, states: [] });
  other.say(id, { state: "ready" });
  await expect.poll(() => other.sent("machine.close").length).toBe(1);
  expect((await me.machine(id)).state.run).toBe(1);
});

it("corrects the times of a host with a wrong clock", async () => {
  const hour = 3_600_000;
  const server = await testServer();
  const slow = new Date(Date.now() - hour).toISOString();
  const host = playHost({
    hello: { time: slow },
    answers: { "machine.open": () => ({}) },
  });
  await host.connect(server);
  const me = person(server);
  const test = await me.open();
  const id = test.machines[0]?.id ?? "";
  const at = new Date(Date.now() - hour).toISOString();
  host.event("machine.state", { machine: id, run: 1, at, state: "starting" });
  await expect.poll(() => me.state(id)).toBe("starting");
  const { state } = (await me.machine(id)) as Machine;
  expect(Math.abs(Date.parse(state.at) - Date.now())).toBeLessThan(5000);
});

it("does not close what is closed already", async () => {
  const { server, host, me, id, ids } = await ready({}, 2);
  const [, other = ""] = ids;
  await lose(server.services, host.drop);
  host.stop(id, "idle");
  await host.connect(server);
  expect(await me.state(id)).toBe("closed");
  expect((await me.machine(id)).failure).toBeNull();

  // Hosts list a closed machine for a while, the server knows it by now.
  await lose(server.services, host.drop);
  await host.connect(server);
  expect(await me.state(other)).toBe("ready");
  expect(host.sent("machine.close")).toEqual([]);
});

it("shows the place in the line of a host", async () => {
  const server = await testServer();
  const host = playHost({
    answers: {
      "machine.open": ({ machine }: { machine: string }) => {
        host.machines.set(machine, { run: 1, states: [] });
        const line = { state: "queued", reason: "no_room" } as const;
        host.say(machine, { ...line, place: 2, message: "Low on memory" });
        return {};
      },
    },
  });
  await host.connect(server);
  const me = person(server);
  const test = await me.open();
  const id = test.machines[0]?.id ?? "";
  await expect
    .poll(async () => (await me.machine(id)).state)
    .toMatchObject({ state: "queued", place: 2, message: "Low on memory" });
  host.say(id, { state: "starting" });
  host.say(id, { state: "ready" });
  await expect.poll(() => me.state(id)).toBe("ready");
});
