import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, test } from "vitest";
import type { Build } from "../../../types/apps.ts";
import type { HostParams } from "../../../types/host-protocol.ts";
import type { Test, TestWait } from "../../../types/tests.ts";
import { Problem } from "../../http/errors.ts";
import { debian, person, playHost } from "../lib/machines.ts";
import { testServer, type TestServer } from "../lib/server.ts";

const deb = fs.readFileSync(
  path.join(import.meta.dirname, "fixtures/files/hello.deb"),
);

async function addDeb(server: TestServer, more: object = {}): Promise<Build> {
  const { body: upload } = await server.ask("POST /app-uploads", {
    body: { name: "hello.deb", size: deb.length },
  });
  await fetch(`${server.url}/api/v1/app-uploads/${upload.id}?offset=0`, {
    method: "PUT",
    headers: { "Content-Type": "application/octet-stream" },
    body: new Uint8Array(deb),
  });
  return person(server).must("POST /builds", { uploads: [upload.id], ...more });
}

/** A host that installs and opens. `install` is what the installer says. */
async function start(
  install: () => unknown = () => ({
    exitCode: 0,
    apps: [{ id: "hello", name: "Hello" }],
  }),
) {
  const server = await testServer();
  const calls: { method: string; params: object }[] = [];
  const host = playHost({
    systems: [debian, { ...debian, id: "windows-11", family: "windows" }],
    answers: {
      "machine.install": (params: never) => {
        calls.push({ method: "install", params });
        return install();
      },
      "machine.launch": (params: never) => {
        calls.push({ method: "launch", params });
        return { outcome: "opened" };
      },
    },
  });
  await host.connect(server);
  const me = person(server);
  const open = (build: Build, more: object = {}): Promise<Test> =>
    me.must("POST /tests", {
      name: "A test",
      build: build.id,
      systems: [{ system: "debian-13" }],
      ...more,
    });
  const launches = () => calls.filter(({ method }) => method === "launch");
  const installs = () => calls.filter(({ method }) => method === "install");
  return { server, host, me, open, calls, launches, installs };
}

const firstOf = ({ machines }: Test) => {
  const [machine] = machines;
  if (!machine) throw new Error("no machine");
  return machine.id;
};

type Install = HostParams<"machine.install">;
type Launch = HostParams<"machine.launch">;

describe("a test with a build", () => {
  test("lets the host copy its file while the machine starts", async () => {
    const { server, host, open, calls, installs } = await start();
    await open(await addDeb(server));
    await expect.poll(() => calls.length).toBe(2);
    const [opened] = host.sent("machine.open");
    const { file: early } = opened?.params as HostParams<"machine.open">;
    const { file } = installs()[0]?.params as Install;
    expect(early).toMatchObject({
      folder: "downloads",
      file: { name: "hello.deb", sha256: file.sha256 },
    });
    // The host has it now, so nobody can fetch it there any more.
    const after = await fetch(`${server.url}${early?.file.path}`, {
      headers: { Authorization: `Bearer ${server.services.hostToken}` },
    });
    expect(after.status).toBe(404);
  });

  test("tells the host what the file is", async () => {
    const { server, open, installs } = await start();
    const build = await addDeb(server);
    await open(build);
    await expect.poll(() => installs().length).toBe(1);
    expect(installs()[0]?.params).toMatchObject({
      kind: "deb",
      app: build.app.name,
    });
  });

  test("installs the way that was chosen for it", async () => {
    const { server, host, me, open, launches, installs } = await start(() => ({
      apps: [],
      message: "The file is on the desktop",
    }));
    const build = await addDeb(server);
    const copied = await open(build, { install: "copy" });
    expect(copied.setup.install).toBe("copy");
    await expect
      .poll(async () => (await me.timeline(copied.id)).at(-1)?.operation?.state)
      .toBe("done");
    expect(installs()[0]?.params).toMatchObject({ mode: "copy" });
    const [opened] = host.sent("machine.open");
    expect(opened?.params).toMatchObject({ file: { folder: "desktop" } });

    // The next test starts with the same choice, on this system only.
    const { install } = await me.must(`GET /apps/${build.app.id}`);
    expect(install["debian-13"]).toMatchObject({ mode: "copy" });
    expect(Object.keys(install)).toEqual(["debian-13"]);
    await open(build);
    await expect.poll(() => installs().length).toBe(2);
    expect(installs()[1]?.params).toMatchObject({ mode: "copy" });
    expect(launches()).toEqual([]);
  });

  test("opens the app a person picked by its name", async () => {
    const apps = [
      { id: "hello", name: "Hello" },
      { id: "hello-admin", name: "Hello Admin" },
    ];
    const { server, me, open, launches } = await start(() => ({
      exitCode: 0,
      apps,
    }));
    const build = await addDeb(server);
    const pick = (name: string) =>
      me.must(`PUT /apps/${build.app.id}/install/debian-13`, {
        mode: "quiet",
        arguments: [],
        open: name,
        waitSeconds: 60,
      });
    await pick("Hello Admin");
    await open(build);
    await expect.poll(() => launches().length).toBe(1);
    expect((launches()[0]?.params as Launch).target).toEqual({
      kind: "app",
      id: "hello-admin",
    });
    await pick("/opt/hello/hello");
    await open(build);
    await expect.poll(() => launches().length).toBe(2);
    expect((launches()[1]?.params as Launch).target).toEqual({
      kind: "path",
      path: "/opt/hello/hello",
    });
  });

  test("leaves an installer nobody knows to the person", async () => {
    const { server, me, open, launches } = await start(() => ({
      apps: [],
      message: "It is open for you",
    }));
    const build = await addDeb(server);
    await me.must(`PUT /apps/${build.app.id}/install/debian-13`, {
      mode: "quiet",
      arguments: [],
      open: "/usr/bin/hello",
      waitSeconds: 60,
    });
    const test = await open(build);
    await expect
      .poll(async () => (await me.timeline(test.id)).at(-1)?.operation?.state)
      .toBe("done");
    expect(launches()).toEqual([]);
  });

  test("installs its file and opens the app", async () => {
    const { server, open, me, calls, installs } = await start();
    const test = await open(await addDeb(server));
    await expect
      .poll(() => calls.map((c) => c.method))
      .toEqual(["install", "launch"]);
    const { file, mode } = installs()[0]?.params as Install;
    expect(mode).toBe("quiet");
    expect(file).toMatchObject({
      name: "hello.deb",
      size: deb.length,
      sha256: createHash("sha256").update(deb).digest("hex"),
    });
    expect((calls[1]?.params as Launch).target).toEqual({
      kind: "app",
      id: "hello",
    });
    // The address of the file works once it is over no more.
    const after = await fetch(`${server.url}${file.path}`, {
      headers: { Authorization: `Bearer ${server.services.hostToken}` },
    });
    expect(after.status).toBe(404);
    const timeline = await me.timeline(test.id);
    expect(
      timeline.flatMap(({ operation }) =>
        operation?.state === "done" ? [operation.kind] : [],
      ),
    ).toEqual(["install", "launch"]);
  });

  test("does it again after a wipe", async () => {
    const { server, open, me, calls } = await start();
    const test = await open(await addDeb(server));
    await expect.poll(() => calls.length).toBe(2);
    await me.must(`POST /machines/${firstOf(test)}/wipe`);
    await expect.poll(() => calls.length).toBe(4);
  });

  test("installs its file once more when asked", async () => {
    const { server, open, me, calls, installs } = await start();
    const test = await open(await addDeb(server));
    await expect.poll(() => calls.length).toBe(2);
    const again = await me.must(`POST /machines/${firstOf(test)}/install`, {});
    expect(again).toMatchObject({ kind: "install", state: "done" });
    expect(installs()).toHaveLength(2);

    const plain = await me.must("POST /tests", {
      name: "No app",
      systems: [{ system: "debian-13" }],
    });
    await expect
      .poll(async () => (await me.must(`GET /tests/${plain.id}`)).state)
      .toBe("running");
    const { status } = await server.ask(
      `POST /machines/${firstOf(plain)}/install`,
      { body: {} },
    );
    expect(status).toBe(404);
  });

  test("leaves the app closed when the installer fails", async () => {
    const { server, open, me, launches } = await start(
      () => new Problem("installer_failed", "Code 1603"),
    );
    const test = await open(await addDeb(server));
    await expect
      .poll(async () => (await me.timeline(test.id)).at(-1)?.operation?.state)
      .toBe("failed");
    expect(launches()).toEqual([]);
  });

  test("uses the install settings of the app", async () => {
    const { server, open, me, calls, launches, installs } = await start();
    const build = await addDeb(server);
    const set = (install: object) =>
      me.must(`PUT /apps/${build.app.id}/install/debian-13`, {
        mode: "quiet",
        arguments: [],
        open: null,
        waitSeconds: 60,
        ...install,
      });
    await set({ open: "/usr/bin/hello", arguments: ["/S"] });
    await open(build);
    await expect.poll(() => calls.length).toBe(2);
    expect((installs()[0]?.params as Install).arguments).toEqual(["/S"]);
    expect(launches()[0]?.params).toMatchObject({
      target: { kind: "path", path: "/usr/bin/hello" },
      timeoutSeconds: 60,
    });

    // A person goes through the installer, so nothing is opened for them.
    await set({ mode: "manual" });
    const manual = await open(build);
    await expect
      .poll(async () => (await me.timeline(manual.id)).at(-1)?.operation?.state)
      .toBe("done");
    expect(launches()).toHaveLength(1);
  });

  test("of a web address opens it", async () => {
    const { open, me, calls } = await start();
    const build: Build = await me.must("POST /builds", {
      link: "https://app.example/start",
      as: "web",
    });
    await open(build);
    await expect.poll(() => calls.length).toBe(1);
    expect(calls[0]).toMatchObject({
      method: "launch",
      params: { target: { kind: "url", url: "https://app.example/start" } },
    });
  });

  test("takes one more machine", async () => {
    const { server, open, me, calls } = await start();
    const test = await open(await addDeb(server));
    await me.must(`POST /tests/${test.id}/machines`, { system: "debian-13" });
    await expect.poll(() => calls.length).toBe(4);
  });

  test("says when no file fits a system", async () => {
    const { server, me } = await start();
    const build = await addDeb(server);
    const answer = await me.ask("POST /tests", {
      name: "A test",
      build: build.id,
      systems: [{ system: "windows-11" }],
    });
    expect(answer.status).toBe(400);
    expect(answer.body.error.message).toMatch(/No file of this build works on/);
    const unknown = await me.ask("POST /tests", {
      name: "A test",
      build: build.id,
      systems: [{ system: "debian-13", file: "nothing" }],
    });
    expect(unknown.status).toBe(404);
    expect((await me.must("GET /tests")).items).toEqual([]);
  });

  test("is listed on the app", async () => {
    const { server, open, me } = await start();
    const build = await addDeb(server);
    const test = await open(build);
    const app = await me.must(`GET /apps/${build.app.id}`);
    expect(app.lastTest).toMatchObject({ id: test.id });
  });
});

describe("waiting for a test", () => {
  const wait = (
    me: ReturnType<typeof person>,
    test: Test,
    more = "timeout=10",
  ): Promise<TestWait> => me.must(`GET /tests/${test.id}/wait?${more}`);

  it("answers once the app is open", async () => {
    // No answer yet, the installer still runs.
    const { server, host, me, open } = await start(() => undefined);
    const test = await open(await addDeb(server));
    const early = await wait(me, test, "timeout=0");
    expect(early).toMatchObject({ done: false, outcome: "working" });

    await expect.poll(() => host.sent("machine.install").length).toBe(1);
    const waiting = wait(me, test);
    host.reply(host.sent("machine.install")[0]?.id ?? "", {
      result: { exitCode: 0, apps: [{ id: "hello", name: "Hello" }] },
    });
    await expect(waiting).resolves.toMatchObject({
      done: true,
      outcome: "opened",
      machines: [{ id: firstOf(test), outcome: "opened", message: null }],
      test: { id: test.id },
    });
  });

  it("says that the install failed", async () => {
    const { server, me, open } = await start(
      () => new Problem("internal", "The installer gave up"),
    );
    const test = await open(await addDeb(server));
    await expect(wait(me, test)).resolves.toMatchObject({
      done: true,
      outcome: "install_failed",
      machines: [{ message: "The installer gave up" }],
    });
  });

  it("counts an installer that waits for a person as not opened", async () => {
    const { server, me, open } = await start(() => ({ apps: [] }));
    const test = await open(await addDeb(server));
    await expect(wait(me, test)).resolves.toMatchObject({
      done: true,
      outcome: "not_opened",
    });
  });

  it("is done with ready machines when a person installs", async () => {
    const { server, me, open } = await start();
    const test = await open(await addDeb(server), { install: "manual" });
    await expect(wait(me, test)).resolves.toMatchObject({
      done: true,
      outcome: "ready",
    });
  });

  it("sees a crash after the app was open", async () => {
    const { server, host, me, open } = await start();
    const test = await open(await addDeb(server));
    await wait(me, test);
    host.say(firstOf(test), {
      state: "failed",
      step: "running",
      code: "app_crashed",
      message: "The app stopped",
      usable: true,
    });
    await expect
      .poll(() => wait(me, test, "until=settled&timeout=0"))
      .toMatchObject({ done: true, outcome: "crashed" });
  });

  it("tells a time that was up from a close that was asked for", async () => {
    const { server, host, me, open } = await start(() => undefined);
    const build = await addDeb(server);
    const late = await open(build);
    const stopped = await open(build);
    await expect.poll(() => host.sent("machine.install").length).toBe(2);
    host.stop(firstOf(late), "idle");
    await me.must(`POST /machines/${firstOf(stopped)}/close`);
    await expect(wait(me, late)).resolves.toMatchObject({
      outcome: "timed_out",
    });
    await expect(wait(me, stopped)).resolves.toMatchObject({
      outcome: "closed",
    });
  });
});

describe("a build with a name and a version", () => {
  it("goes to the app of that name, and makes it once", async () => {
    const { server, me } = await start();
    const one = await addDeb(server, { name: "Greeter", version: "2.0" });
    const two = await addDeb(server, { name: "greeter" });
    expect(one.version).toBe("2.0");
    expect(two.app).toEqual(one.app);
    await expect(me.must(`GET /apps/${one.app.id}`)).resolves.toMatchObject({
      name: "Greeter",
      builds: 2,
    });

    const both = await me.ask("POST /builds", {
      uploads: ["u_none"],
      app: one.app.id,
      name: "Greeter",
    });
    expect(both.status).toBe(400);
  });
});
