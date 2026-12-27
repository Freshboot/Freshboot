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
  return { server, host, me, test, id, kept, folder };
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
