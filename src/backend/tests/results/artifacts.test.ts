import fs from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";
import type { KeptFile } from "../../../types/tests.ts";
import { person, playHost } from "../lib/machines.ts";
import { testServer } from "../lib/server.ts";

async function start() {
  const server = await testServer();
  const host = playHost();
  await host.connect(server);
  const me = person(server);
  const test = await me.open();
  const id = test.machines[0]?.id ?? "";
  await expect.poll(() => me.state(id)).toBe("ready");
  const kept = async (): Promise<KeptFile[]> =>
    (await me.must(`GET /tests/${test.id}/artifacts`)).items;
  const folder = path.join(server.dataDir, "results", test.id);
  const pull = () => server.services.artifacts.pullRecordings();
  return { server, host, me, test, id, kept, folder, pull };
}

it("fetches what was left behind while the host was away", async () => {
  const { server, host, id, kept } = await start();
  host.drop();
  host.keep(id, "log", Buffer.from("{}\n"));
  host.keep(id, "recording", Buffer.alloc(300_000, 7));
  await host.connect(server);
  await expect.poll(async () => (await kept()).length).toBe(2);
  expect((await kept()).map(({ kind, size }) => [kind, size])).toEqual(
    expect.arrayContaining([
      ["log", 3],
      ["recording", 300_000],
    ]),
  );
  await expect.poll(() => host.files.size).toBe(0);
});

it("does not keep a damaged file, and the host keeps its copy", async () => {
  const { host, id, kept, folder } = await start();
  const { files } = host;
  const artifact = host.keep(id, "log", Buffer.from("right"));
  files.set(artifact.id, { artifact, content: Buffer.from("wrong") });
  const good = host.keep(id, "log", Buffer.from("good"));
  await expect.poll(async () => (await kept()).length).toBe(1);
  await expect.poll(() => files.has(good.id)).toBe(false);
  await expect.poll(() => fs.readdirSync(folder).length).toBe(1);
  expect(files.has(artifact.id)).toBe(true);
});

it("deletes the files with the test", async () => {
  const { host, me, test, id, kept, folder } = await start();
  host.keep(id, "changes", Buffer.from("x"));
  await expect.poll(async () => (await kept()).length).toBe(1);
  const [file] = await kept();
  await me.must(`DELETE /tests/${test.id}`);
  await expect.poll(() => fs.existsSync(folder)).toBe(false);
  expect((await me.ask(`GET /artifacts/${file?.id}`)).status).toBe(404);
});

it("brings a recording over while the machine runs", async () => {
  const { server, host, me, id, kept, folder, pull } = await start();
  const film = host.record(id);
  await expect.poll(async () => (await me.machine(id)).recording).toBe(true);
  const early = Buffer.alloc(1000, 1);
  film.set(early);
  await expect
    .poll(async () => {
      await pull();
      return (await kept()).map(({ state, size }) => [state, size]);
    })
    .toEqual([["recording", 1000]]);

  // Finishing it changes its first bytes and adds the rest.
  const whole = Buffer.concat([early, Buffer.alloc(500, 3)]);
  whole.fill(2, 24, 40);
  film.finish(whole);
  await expect
    .poll(async () => (await kept()).map(({ state, size }) => [state, size]))
    .toEqual([["complete", 1500]]);
  expect((await me.machine(id)).recording).toBe(false);
  const [file] = await kept();
  const on = server.services.artifacts.find(file?.id ?? "");
  expect(fs.readFileSync(on?.path ?? "").equals(whole)).toBe(true);
  // It went on from what was there.
  const offsets = host.sent("stream.open").map(({ params }) => {
    return (params as { target: { offset: number } }).target.offset;
  });
  expect(offsets).toContain(1000);
  expect(offsets.filter((offset) => offset === 0)).toHaveLength(2);
  expect(fs.readdirSync(folder)).toHaveLength(1);
  await expect.poll(() => host.files.size).toBe(0);
});

it("fetches it again when what came before does not fit", async () => {
  const { server, host, id, kept, pull } = await start();
  const film = host.record(id);
  film.set(Buffer.alloc(1000, 1));
  await expect
    .poll(async () => {
      await pull();
      return (await kept())[0]?.size;
    })
    .toBe(1000);
  // Like after a repair, where the end of the file is another one.
  const whole = Buffer.alloc(1200, 5);
  film.finish(whole, { incomplete: true });
  await expect.poll(async () => (await kept())[0]?.state).toBe("incomplete");
  const [file] = await kept();
  const on = server.services.artifacts.find(file?.id ?? "");
  expect(fs.readFileSync(on?.path ?? "").equals(whole)).toBe(true);
});

it("forgets a recording that came to nothing", async () => {
  const { host, me, id, kept } = await start();
  const film = host.record(id);
  await expect.poll(async () => (await kept()).length).toBe(1);
  const [file] = await kept();
  expect((await me.ask(`GET /artifacts/${file?.id}`)).status).toBe(404);
  film.drop();
  await expect.poll(async () => (await kept()).length).toBe(0);
});

it("keeps what arrived of a recording the host lost", async () => {
  const { server, host, me, id, kept, pull } = await start();
  const film = host.record(id);
  film.set(Buffer.alloc(800, 1));
  await expect
    .poll(async () => {
      await pull();
      return (await kept())[0]?.size;
    })
    .toBe(800);
  host.drop();
  host.growing.clear();
  await host.connect(server);
  await expect
    .poll(async () => (await kept()).map(({ state, size }) => [state, size]))
    .toEqual([["incomplete", 800]]);
  expect((await me.machine(id)).recording).toBe(false);
});

it("deletes one log, and nothing else by itself", async () => {
  const { host, me, id, kept, folder } = await start();
  host.keep(id, "log", Buffer.from("{}\n"));
  host.keep(id, "changes", Buffer.from("x"));
  await expect.poll(async () => (await kept()).length).toBe(2);
  const of = async (kind: string) =>
    (await kept()).find((file) => file.kind === kind)?.id;

  const list = await of("changes");
  expect((await me.ask(`DELETE /artifacts/${list}`)).status).toBe(409);
  const log = await of("log");
  await me.must(`DELETE /artifacts/${log}`);
  expect((await kept()).map((file) => file.kind)).toEqual(["changes"]);
  expect((await me.ask(`GET /artifacts/${log}`)).status).toBe(404);
  expect(fs.readdirSync(folder)).toEqual([list]);
});
