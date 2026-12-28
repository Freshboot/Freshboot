import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";
import type { KeptFile, Test } from "../../../types/tests.ts";
import { visible } from "../../../types/text.ts";
import { person, playHost } from "../lib/machines.ts";
import { testServer } from "../lib/server.ts";

const DAY = 24 * 60 * 60_000;
const has = (program: string) => spawnSync(program, ["-h"]).error === undefined;

/** A small picture that is a real PNG. */
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGD4DwABBAEAfbLI3wAAAABJRU5ErkJggg==",
  "base64",
);

async function start() {
  const server = await testServer();
  const host = playHost();
  await host.connect(server);
  const me = person(server);
  const kept = async (test: string): Promise<KeptFile[]> =>
    (await me.must(`GET /tests/${test}/artifacts`)).items;
  /** A test with one machine that is ready. */
  const open = async (more: object = {}) => {
    const test = await me.open(1, more);
    const id = test.machines[0]?.id ?? "";
    await expect.poll(() => me.state(id)).toBe("ready");
    return { test, id };
  };
  const close = async (test: Test) => {
    await me.must(`POST /tests/${test.id}/close`);
    await expect
      .poll(async () => (await me.must(`GET /tests/${test.id}`)).state)
      .toBe("finished");
  };
  const download = async (route: string) => {
    const response = await fetch(`${server.url}/api/v1${route}`);
    return {
      status: response.status,
      headers: response.headers,
      content: Buffer.from(await response.arrayBuffer()),
    };
  };
  return { server, host, me, kept, open, close, download };
}

/** The files of a zip that stores without compressing. */
function unzip(content: Buffer) {
  const files = new Map<string, Buffer>();
  let at = 0;
  while (content.readUInt32LE(at) === 0x04034b50) {
    const size = content.readUInt32LE(at + 22);
    const name = content.readUInt16LE(at + 26);
    const extra = content.readUInt16LE(at + 28);
    const begin = at + 30 + name + extra;
    files.set(
      content.toString("utf8", at + 30, at + 30 + name),
      content.subarray(begin, begin + size),
    );
    at = begin + size;
  }
  return files;
}

it("keeps what people say, and never says it itself", async () => {
  const { me, open, close } = await start();
  const { test, id } = await open({ name: "Login" });
  expect(test.mark).toBeNull();
  expect(test.machines[0]?.mark).toBeNull();
  await me.must(`PUT /machines/${id}/mark`, {
    verdict: "problem",
    comment: "The window stays empty",
  });
  await me.must(`PUT /tests/${test.id}/mark`, { verdict: "works" });
  await me.must(`POST /machines/${id}/notes`, { text: "Tried twice" });
  await close(test);
  const after: Test = await me.must(`GET /tests/${test.id}`);
  expect(after.mark).toMatchObject({ verdict: "works", comment: "" });
  expect(after.machines[0]?.mark).toMatchObject({
    verdict: "problem",
    comment: "The window stays empty",
    by: { name: after.owner?.name },
  });
  const notes = (await me.timeline(test.id)).filter((e) => e.what === "note");
  expect(notes).toMatchObject([{ message: "Tried twice" }]);
  await me.must(`PUT /tests/${test.id}/mark`, { verdict: "unchecked" });
  expect((await me.must(`GET /tests/${test.id}`)).mark).toBeNull();
});

it("finds tests by name, system, mark and state", async () => {
  const { me, open, close } = await start();
  const first = await open({ name: "Login_screen" });
  const second = await open({ name: "Other" });
  await me.must(`PUT /machines/${second.id}/mark`, { verdict: "problem" });
  await close(first.test);
  const names = async (query: string) =>
    ((await me.must(`GET /tests?${query}`)).items as Test[]).map((t) => t.name);
  expect(await names("q=login")).toEqual(["Login_screen"]);
  // Nothing in a search means anything but itself.
  expect(await names("q=n_s")).toEqual(["Login_screen"]);
  expect(await names("q=t_e")).toEqual([]);
  expect(await names("q=%25")).toEqual([]);
  expect(await names("mark=problem")).toEqual(["Other"]);
  expect(await names("mark=unchecked")).toEqual(["Login_screen"]);
  expect(await names("mark=works")).toEqual([]);
  expect(await names("system=debian-13")).toHaveLength(2);
  expect(await names("system=ubuntu-26.04")).toEqual([]);
  expect(await names("open=false")).toEqual(["Login_screen"]);
  expect(await names("open=true")).toEqual(["Other"]);
});

it("records unless a person or an admin says no", async () => {
  const { server, host, me, open } = await start();
  const asked = () =>
    host.sent("machine.open").map(({ params }) => {
      return (params as { record: boolean }).record;
    });
  await open();
  await open({ record: false });
  expect(asked()).toEqual([true, false]);

  server.services.settings.change({ "results.record": false });
  expect((await me.must("GET /result-options")).record).toBe(false);
  const { test, id } = await open();
  expect(test.setup.record).toBe(false);
  expect(asked().at(-1)).toBe(false);
  const refused = await me.ask("POST /tests", {
    name: "A test",
    systems: [{ system: "debian-13" }],
    record: true,
  });
  expect(refused.status).toBe(403);
  expect(
    (await me.ask(`POST /machines/${id}/record`, { on: true })).status,
  ).toBe(403);
});

it("removes old tests and keeps the pinned ones", async () => {
  const { server, host, me, kept, open, close } = await start();
  const tests: Test[] = [];
  for (const name of ["old", "pinned", "running"]) {
    const { test, id } = await open({ name });
    host.keep(id, "log", Buffer.from("{}\n"));
    await expect.poll(async () => (await kept(test.id)).length).toBe(1);
    tests.push(test);
  }
  const [old, pinned, running] = tests as [Test, Test, Test];
  await me.must(`PATCH /tests/${pinned.id}`, { pinned: true });
  await close(old);
  await close(pinned);
  const names = async () =>
    ((await me.must("GET /tests")).items as Test[]).map((t) => t.name);
  const { cleanup, audit } = server.services;
  cleanup.run(Date.now() + 29 * DAY);
  expect(await names()).toHaveLength(3);
  expect((await me.must(`GET /tests/${old.id}`)).keptUntil).not.toBeNull();
  expect((await me.must(`GET /tests/${pinned.id}`)).keptUntil).toBeNull();

  const folder = path.join(server.dataDir, "results", old.id);
  expect(fs.existsSync(folder)).toBe(true);
  cleanup.run(Date.now() + 31 * DAY);
  expect(await names()).toEqual(["running", "pinned"]);
  await expect.poll(() => fs.existsSync(folder)).toBe(false);
  expect(fs.existsSync(path.join(server.dataDir, "results", running.id))).toBe(
    true,
  );
  expect(audit.list({ limit: 10 }).items[0]).toMatchObject({
    action: "results.removed",
    targetName: "old",
    details: { reason: "age", bytes: 3 },
  });
});

it("removes the oldest ones when the files take too much", async () => {
  const { server, me, open, close } = await start();
  const tests: Test[] = [];
  for (const name of ["first", "second"]) {
    const { test } = await open({ name });
    await close(test);
    tests.push(test);
  }
  const { cleanup, artifacts, settings } = server.services;
  settings.change({ "results.maxStorageGb": 1 });
  const big = 0.7 * 1024 ** 3;
  artifacts.sizes = () => new Map(tests.map(({ id }) => [id, big]));
  cleanup.run();
  expect(
    ((await me.must("GET /tests")).items as Test[]).map((t) => t.name),
  ).toEqual(["second"]);
});

it("removes what a crash left of a clip, not one being cut", async () => {
  const { server } = await start();
  const [old, fresh] = ["old", "fresh"].map((name) => {
    const folder = path.join(server.dataDir, "results", `.clip-${name}`);
    fs.mkdirSync(folder);
    return folder;
  }) as [string, string];
  const before = new Date(Date.now() - 2 * 60 * 60_000);
  fs.utimesSync(old, before, before);
  server.services.cleanup.run();
  expect([fs.existsSync(old), fs.existsSync(fresh)]).toEqual([false, true]);
});

it("keeps an edited copy beside the screenshot", async () => {
  const { server, host, kept, open, download } = await start();
  const { test, id } = await open();
  host.keep(id, "screenshot", Buffer.from("as it was"));
  await expect.poll(async () => (await kept(test.id)).length).toBe(1);
  const [shot] = await kept(test.id);
  const send = (body: Buffer, type = "image/png") =>
    fetch(`${server.url}/api/v1/artifacts/${shot?.id}/copies`, {
      method: "POST",
      headers: { "Content-Type": type, "Sec-Fetch-Site": "same-origin" },
      body: new Uint8Array(body),
    });
  expect((await send(Buffer.from("<script>alert(1)</script>"))).status).toBe(
    400,
  );
  expect((await send(png, "text/html")).status).toBe(400);
  const made = await send(png);
  expect(made.status).toBe(200);
  const copy = (await made.json()) as KeptFile;
  expect(copy).toMatchObject({ copyOf: shot?.id, kind: "screenshot" });
  expect((await kept(test.id)).map(({ sha256 }) => sha256)).toContain(
    shot?.sha256,
  );
  const got = await download(`/artifacts/${copy.id}`);
  expect(got.content.equals(png)).toBe(true);
  expect(got.headers.get("content-type")).toBe("image/png");
  expect(got.headers.get("content-security-policy")).toContain("sandbox");
  expect(got.headers.get("content-disposition")).toContain("attachment");
});

it("gives everything of a test as a zip that reads without a server", async () => {
  const { host, me, kept, open, close, download } = await start();
  const hostile = '<img src=x onerror="alert(1)">\u001b[2J\u202e';
  const { test, id } = await open({ name: "Zip <b>test</b>" });
  host.keep(id, "screenshot", png);
  const line = { level: "info", source: "app", text: hostile };
  host.keep(
    id,
    "log",
    Buffer.from(`${JSON.stringify(line)}\nnot json\u0007\n`),
  );
  await expect.poll(async () => (await kept(test.id)).length).toBe(2);
  await me.must(`POST /machines/${id}/notes`, { text: hostile });
  host.say(id, {
    state: "failed",
    step: "installing",
    code: "installer_failed",
    message: "The installer failed",
    details: ["Error 1921 <i>here</i>"],
    usable: true,
  });
  await expect.poll(() => me.state(id)).toBe("failed");
  await close(test);

  const got = await download(`/tests/${test.id}/download`);
  expect(got.status).toBe(200);
  expect(got.headers.get("content-disposition")).toContain("Zip-b-test-b.zip");
  const files = unzip(got.content);
  expect([...files.keys()].sort()).toEqual(
    [
      "report.html",
      "data.json",
      "1-Debian-13/screenshots/1-by-hand.png",
      "1-Debian-13/log-1.jsonl",
      "1-Debian-13/log-1.txt",
    ].sort(),
  );
  const page = files.get("report.html")?.toString() ?? "";
  expect(page).not.toContain("<img src=x");
  expect(page).not.toContain("<b>test");
  expect(page).not.toContain("\u001b");
  expect(page).not.toContain("<script");
  expect(page).toContain("&lt;img src=x");
  expect(page).toContain("Error 1921 &lt;i&gt;here&lt;/i&gt;");
  expect(page).toContain('src="1-Debian-13/screenshots/1-by-hand.png"');
  const text = files.get("1-Debian-13/log-1.txt")?.toString() ?? "";
  expect(text).toContain('<img src=x onerror="alert(1)">\u241b[2J[U+202E]');
  expect(text).toContain("not json\u2407");

  const only = unzip(
    (await download(`/tests/${test.id}/download?only=screenshots`)).content,
  );
  expect([...only.keys()]).toEqual(["1-Debian-13/screenshots/1-by-hand.png"]);

  // Other programs read it too.
  if (has("unzip")) {
    const file = path.join(fs.mkdtempSync("/tmp/freshboot-zip-"), "a.zip");
    fs.writeFileSync(file, got.content);
    execFileSync("unzip", ["-tq", file]);
    fs.rmSync(path.dirname(file), { recursive: true });
  }
});

it.skipIf(!has("ffmpeg"))("cuts a part of a recording", async () => {
  const { host, kept, open, download } = await start();
  const folder = fs.mkdtempSync("/tmp/freshboot-clip-");
  const film = path.join(folder, "film.mp4");
  execFileSync("ffmpeg", [
    ..."-loglevel error -f lavfi -i testsrc=size=160x120:rate=10".split(" "),
    ..."-t 12 -c:v libx264 -g 20".split(" "),
    film,
  ]);
  const { test, id } = await open();
  host.keep(id, "recording", fs.readFileSync(film));
  await expect.poll(async () => (await kept(test.id)).length).toBe(1);
  const [file] = await kept(test.id);
  const clip = await download(`/artifacts/${file?.id}/clip?from=3&to=7`);
  expect(clip.status).toBe(200);
  expect(clip.headers.get("content-type")).toBe("video/mp4");
  fs.writeFileSync(film, clip.content);
  const seconds = execFileSync("ffprobe", [
    ..."-v error -show_entries format=duration -of csv=p=0".split(" "),
    film,
  ]);
  expect(Number(seconds)).toBeGreaterThan(3.5);
  expect(Number(seconds)).toBeLessThan(4.6);
  for (const range of ["from=5&to=5", "from=-1&to=2", "from=0&to=4000"]) {
    const answer = await download(`/artifacts/${file?.id}/clip?${range}`);
    expect(answer.status, range).toBe(400);
  }
  fs.rmSync(folder, { recursive: true });
});

it("puts what changed into the zip, also as a table", async () => {
  const { host, kept, open, close, download } = await start();
  const { test, id } = await open({ name: "Changes" });
  const none = { added: 0, changed: 0, removed: 0 };
  const lines = [
    {
      format: "freshboot.changes",
      version: 1,
      system: "debian-13",
      family: "linux",
      at: "2026-12-28T10:00:00Z",
      tookMs: 1,
      total: { ...none, added: 1 },
      sections: { files: { ...none, added: 1 } },
      addedBytes: 5,
      removedBytes: 0,
      marks: { setuid: 1 },
      personal: none,
      hidden: { idle: 2 },
      truncated: false,
    },
    { section: "files", change: "added", name: "/usr/bin/demo", size: 5 },
  ];
  const text = lines.map((line) => `${JSON.stringify(line)}\n`).join("");
  host.keep(id, "changes", Buffer.from(text));
  await expect.poll(async () => (await kept(test.id)).length).toBe(1);
  await close(test);
  const { content } = await download(`/tests/${test.id}/download`);
  const files = unzip(content);
  expect(files.get("1-Debian-13/changes-1-by-hand.jsonl")?.toString()).toBe(
    text,
  );
  expect(files.get("1-Debian-13/changes-1-by-hand.csv")?.toString()).toContain(
    "files,added,/usr/bin/demo",
  );
  const page = files.get("report.html")?.toString();
  expect(page).toContain("not a virus check");
  expect(page).toContain("<td>files</td><td>1</td>");
  expect(page).toContain("2 changes that the system makes by itself");
});

it("shows what could hide or move text", () => {
  expect(visible("a\tb\u0000\u0008\n\u007f\u009b\u2066")).toBe(
    "a\tb\u2400\u2408\u240a\u2421[U+009B][U+2066]",
  );
});
