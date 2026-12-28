import { expect, it } from "vitest";
import type { Operation, Test } from "../../../types/tests.ts";
import { Problem } from "../../http/errors.ts";
import { debian, person, playHost } from "../lib/machines.ts";
import { addHost, testServer } from "../lib/server.ts";

const firstOf = ({ machines }: Test) => {
  const [machine] = machines;
  if (!machine) throw new Error("no machine");
  return machine.id;
};

async function start(options: Parameters<typeof playHost>[0] = {}) {
  const server = await testServer();
  const host = playHost(options);
  await host.connect(server);
  return { server, host, me: person(server) };
}

/** Opens a test with one machine that is ready. */
async function ready(options: Parameters<typeof playHost>[0] = {}) {
  const all = await start(options);
  const test = await all.me.open();
  const id = firstOf(test);
  await expect.poll(() => all.me.state(id)).toBe("ready");
  return { ...all, test, id };
}

it("opens, uses, wipes and closes a machine", async () => {
  const { host, me, test, id } = await ready();
  expect(test).toMatchObject({
    name: "A test",
    owner: { name: "dev" },
    setup: {
      network: { mode: "internet", conditions: {} },
      lifetimeSeconds: 7200,
      timeZone: "UTC",
    },
  });
  expect(host.sent("machine.open")[0]?.params).toMatchObject({
    machine: id,
    size: { cpus: 2, memoryMb: 2048 },
    limits: { lifetimeSeconds: 7200, idleSeconds: 1200 },
    network: { mode: "internet", allow: [] },
  });
  const { closesAt } = await me.machine(id);
  const left = Date.parse(closesAt ?? "") - Date.now();
  expect(left).toBeGreaterThan(7_190_000);
  expect(left).toBeLessThan(7_201_000);
  expect((await me.must(`GET /tests/${test.id}`)).state).toBe("running");

  const command = await me.ask(`POST /machines/${id}/command`, {
    command: "uname",
  });
  expect(command).toMatchObject({
    status: 200,
    body: {
      kind: "command",
      subject: "uname",
      state: "done",
      by: { name: "dev" },
      error: null,
      result: { exitCode: 0, stdout: "uname" },
    },
  });

  expect(await me.must(`POST /machines/${id}/wipe`)).toMatchObject({ id });
  await expect
    .poll(async () => (await me.machine(id)).state)
    .toMatchObject({ state: "ready", run: 2 });
  await me.must(`POST /machines/${id}/close`);
  await expect.poll(() => me.state(id)).toBe("closed");
  const over: Test = await me.must(`GET /tests/${test.id}`);
  expect(over.state).toBe("finished");
  expect(over.endedAt).toBe(over.machines[0]?.endedAt);
  expect(over.endedAt).not.toBeNull();

  const timeline = await me.timeline(test.id);
  expect(
    timeline.map(({ what, run, state, operation }) =>
      [run, state?.state ?? operation?.kind ?? what].join(" "),
    ),
  ).toEqual([
    "1 starting",
    "1 ready",
    "1 command",
    "1 wipe",
    "1 closing",
    "1 closed",
    "2 starting",
    "2 ready",
    "2 close",
    "2 closing",
    "2 closed",
  ]);
  expect(timeline.every(({ endedAt }) => endedAt !== null)).toBe(true);
});

it("gives the timeline in pages", async () => {
  const { me, test } = await ready();
  const url = `GET /tests/${test.id}/timeline`;
  const first = await me.must(`${url}?limit=1`);
  expect(first.items[0].state.state).toBe("starting");
  const cursor = encodeURIComponent(first.next);
  const second = await me.must(`${url}?limit=1&cursor=${cursor}`);
  expect(second.items[0].state.state).toBe("ready");
  expect(second.next).toBeNull();
});

it("tells how each action went", async () => {
  const { host, me, id } = await ready({
    answers: { "machine.exec": () => undefined },
  });
  const run = (wait: number): Promise<{ status: number; body: Operation }> =>
    me.ask(`POST /machines/${id}/command?wait=${wait}`, { command: "x" });
  const slow = await run(0);
  expect(slow).toMatchObject({ status: 202, body: { state: "running" } });

  const answers: [string, string][] = [
    ["exec_failed", "failed"],
    ["timed_out", "timed_out"],
    ["not_supported", "not_supported"],
    ["unknown_method", "not_supported"],
    ["cancelled", "cancelled"],
  ];
  for (const [code, state] of answers) {
    const { body } = await run(0);
    const waiting = me.must(`GET /operations/${body.id}?wait=5`);
    host.reply(body.id, { error: { code, message: "No" } });
    expect(await waiting).toMatchObject({
      state,
      result: null,
      error: { code, message: "No" },
    });
  }
  const { subject, state } = await me.must(`GET /operations/${slow.body.id}`);
  expect({ subject, state }).toEqual({ subject: "x", state: "running" });
});

it("refuses actions while a machine is not ready", async () => {
  const { host, me } = await start({
    answers: { "machine.open": () => undefined },
  });
  const id = firstOf(await me.open());
  const answer = await me.ask(`POST /machines/${id}/command`, { command: "x" });
  expect(answer).toMatchObject({
    status: 409,
    body: { error: { code: "not_ready" } },
  });
  expect(host.sent("machine.exec")).toEqual([]);
});

it("keeps a screenshot", async () => {
  const { host, me, id, test, server } = await ready();
  const { body } = await me.ask(`POST /machines/${id}/screenshot`);
  expect(body).toMatchObject({
    state: "done",
    result: { machine: id, kind: "screenshot", type: "image/png" },
  });
  const response = await fetch(
    `${server.url}/api/v1/artifacts/${body.result.id}`,
  );
  expect(response.headers.get("content-type")).toBe("image/png");
  expect(response.headers.get("content-disposition")).toMatch(/^attachment/);
  expect(await response.text()).toBe("a picture");
  expect(await me.must(`GET /tests/${test.id}/artifacts`)).toEqual({
    items: [body.result],
    next: null,
  });
  await expect.poll(() => host.files.size).toBe(0);
});

it("gets a file from a machine", async () => {
  const { server, id } = await ready();
  const response = await fetch(
    `${server.url}/api/v1/machines/${id}/files/content?path=${encodeURIComponent('C:\\a "b".html')}`,
  );
  expect(response.headers.get("content-type")).toBe("application/octet-stream");
  expect(response.headers.get("content-disposition")).toContain("attachment");
  expect(await response.text()).toBe("a file");
});

it("installs an upload and lets the host fetch it once it is asked", async () => {
  const got = Promise.withResolvers<{ path: string }>();
  const { server, host, me, id } = await ready({
    answers: {
      "machine.install": ({ file }: { file: { path: string } }) =>
        got.resolve(file),
    },
  });
  const upload = await fetch(`${server.url}/api/v1/uploads?name=my%20app.deb`, {
    method: "POST",
    headers: { "Content-Type": "application/octet-stream" },
    body: "the app",
  });
  const { id: file, sha256 } = (await upload.json()) as Record<string, string>;
  const { body } = await me.ask(`POST /machines/${id}/install?wait=0`, {
    file,
  });
  const ref = await got.promise;
  expect(ref).toMatchObject({ name: "my app.deb", size: 7, sha256 });

  const fetchAs = (token: string) =>
    fetch(server.url + ref.path, {
      headers: { Authorization: `Bearer ${token}` },
    });
  const { hostToken } = server.services;
  expect(await (await fetchAs(hostToken)).text()).toBe("the app");
  // Another host has no use for it.
  expect((await fetchAs(addHost(server).token)).status).toBe(404);

  host.reply(body.id, { result: { exitCode: 0, apps: [] } });
  expect(await me.must(`GET /operations/${body.id}?wait=5`)).toMatchObject({
    state: "done",
    subject: "my app.deb",
  });
  expect((await fetchAs(hostToken)).status).toBe(404);
});

it("extends the time and warns before the end", async () => {
  const { host, me, id } = await ready();
  const closesAt = new Date(Date.now() + 120_000).toISOString();
  const warn = (reason: "idle" | "lifetime") =>
    host.event("machine.closing_soon", {
      machine: id,
      run: 1,
      reason,
      closesAt,
    });
  const warned = async () => (await me.machine(id)).closingSoon;
  warn("idle");
  await expect.poll(warned).toEqual({ reason: "idle", at: closesAt });
  await me.must(`POST /machines/${id}/command`, { command: "x" });
  expect(await warned()).toBeNull();

  warn("lifetime");
  await expect.poll(warned).toMatchObject({ reason: "lifetime" });
  const after = await me.must(`POST /machines/${id}/extend`, { seconds: 600 });
  expect(after.closingSoon).toBeNull();
  expect(Date.parse(after.closesAt) - Date.now()).toBeGreaterThan(590_000);
  expect(host.sent("machine.limits")[0]?.params).toMatchObject({
    limits: { lifetimeSeconds: 600, idleSeconds: 1200 },
  });
  const long = { seconds: 7201 };
  expect((await me.ask(`POST /machines/${id}/extend`, long)).status).toBe(400);
});

it("keeps the reason when a machine does not open", async () => {
  const { host, me } = await start({
    answers: {
      "machine.open": () => ({ nonsense: 1 }),
    },
  });
  const id = firstOf(await me.open());
  await expect.poll(() => host.sent("machine.open").length).toBe(1);
  host.machines.set(id, { run: 1, states: [] });
  host.say(id, { state: "starting" });
  host.say(id, {
    state: "failed",
    step: "starting",
    code: "no_kvm",
    message: "KVM is missing",
    usable: false,
  });
  await expect.poll(() => me.state(id)).toBe("closed");
  expect((await me.machine(id)).failure).toEqual({
    step: "starting",
    code: "no_kvm",
    message: "KVM is missing",
  });
});

it("adds machines, runs again and deletes", async () => {
  const { host, me, id, test } = await ready();
  const added = await me.must(`POST /tests/${test.id}/machines`, {
    system: "debian-13",
    size: { cpus: 4, memoryMb: 8192 },
  });
  await expect.poll(() => me.state(added.id)).toBe("ready");
  const again: Test = await me.must(`POST /tests/${test.id}/run-again`);
  expect(again.id).not.toBe(test.id);
  expect(again.machines.map(({ size }) => size.cpus)).toEqual([2, 4]);
  await me.must(`POST /tests/${again.id}/close`);
  await expect
    .poll(async () => (await me.must(`GET /tests/${again.id}`)).state)
    .toBe("finished");
  expect(
    (await me.ask(`POST /tests/${again.id}/machines`, { system: "debian-13" }))
      .status,
  ).toBe(409);

  const listed = async (query: string) =>
    (await me.must(`GET /tests${query}`)).items.map((one: Test) => one.id);
  expect(await listed("")).toEqual([again.id, test.id]);
  expect(await listed("?open=true&owner=me")).toEqual([test.id]);
  const { next } = await me.must("GET /tests?limit=1");
  expect(await listed(`?cursor=${encodeURIComponent(next)}`)).toEqual([
    test.id,
  ]);

  await me.must(`DELETE /tests/${test.id}`);
  expect((await me.ask(`GET /tests/${test.id}`)).status).toBe(404);
  expect((await me.ask(`GET /machines/${id}`)).status).toBe(404);
  await expect.poll(() => host.machines.size).toBe(0);
});

it("says what is wrong with a new test", async () => {
  const { me } = await start({
    systems: [
      debian,
      {
        ...debian,
        id: "windows-11",
        name: "Windows 11",
        state: "not_built",
      },
    ],
  });
  const code = async (body: object) => {
    const answer = await me.ask("POST /tests", {
      name: "X",
      systems: [{ system: "debian-13" }],
      ...body,
    });
    return answer.body.error?.code;
  };
  expect(await code({ name: " " })).toBe("bad_request");
  expect(await code({ systems: [] })).toBe("bad_request");
  expect(await code({ systems: [{ system: "beos" }] })).toBe("not_found");
  expect(await code({ systems: [{ system: "windows-11" }] })).toBe("not_ready");
  expect(
    await code({
      systems: [{ system: "debian-13", size: { cpus: 64, memoryMb: 128 } }],
    }),
  ).toBe("bad_request");
  expect(await code({ build: "b_1" })).toBe("not_found");
  expect(await code({ timeZone: "Mars/Base" })).toBe("bad_request");
  expect(await code({ lifetimeSeconds: 7201 })).toBe("bad_request");
  expect((await me.must("GET /tests")).items).toEqual([]);
});

it("lists what was installed and uninstalls it", async () => {
  const app = { id: "user\\Demo.lnk", name: "Demo" };
  let gone = false;
  const answers = {
    "machine.apps": () => ({ apps: gone ? [] : [app] }),
    "machine.uninstall": ({ app: asked }: { app: string }) => {
      if (asked !== app.id) {
        return new Problem("not_found", "This app is not installed");
      }
      gone = true;
      return { exitCode: 0 };
    },
  };
  const { me, id } = await ready({ answers });
  expect(await me.must(`GET /machines/${id}/apps`)).toEqual({ apps: [app] });
  const wrong = await me.must(`POST /machines/${id}/uninstall`, { app: "x" });
  expect(wrong).toMatchObject({
    kind: "uninstall",
    state: "failed",
    error: { code: "not_found" },
  });
  const done = await me.must(`POST /machines/${id}/uninstall`, { app: app.id });
  expect(done).toMatchObject({ state: "done", result: { exitCode: 0 } });
  expect(await me.must(`GET /machines/${id}/apps`)).toEqual({ apps: [] });
});

it("keeps the lines that explain a failure", async () => {
  const { host, me, id } = await ready();
  const details = ["Error 1921.", "Return value 3."];
  host.say(id, {
    state: "failed",
    step: "installing",
    code: "installer_failed",
    message: "The installer ended with exit code 1603",
    details,
    usable: true,
  });
  await expect
    .poll(async () => (await me.machine(id)).failure)
    .toMatchObject({ code: "installer_failed", details });
});

it("opens one test for a request that is sent twice", async () => {
  const server = await testServer();
  await playHost().connect(server);
  const me = person(server, { "Idempotency-Key": "ci-run-41" });
  const first = await me.open();
  const again = await me.open();
  expect(again.id).toBe(first.id);
  expect((await me.must("GET /tests")).items).toHaveLength(1);

  const other = await me.ask("POST /tests", {
    name: "Another",
    systems: [{ system: "debian-13" }],
  });
  expect(other).toMatchObject({
    status: 409,
    body: { error: { code: "conflict" } },
  });

  await me.must(`DELETE /tests/${first.id}`);
  expect((await me.open()).id).not.toBe(first.id);
});
