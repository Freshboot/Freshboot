import fs from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { expect, it } from "vitest";
import { testServer } from "../lib/server.ts";

const headers = { "Content-Type": "application/octet-stream" };

it("takes a file and forgets it at the next start", async () => {
  const server = await testServer();
  const send = (query: string, init: RequestInit = {}) =>
    fetch(`${server.url}/api/v1/uploads${query}`, {
      method: "POST",
      headers,
      body: "hello",
      ...init,
    });
  const response = await send("?name=a.deb");
  expect(await response.json()).toMatchObject({
    name: "a.deb",
    size: 5,
    sha256: "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824",
  });
  const dir = path.join(server.dataDir, "uploads");
  expect(fs.readdirSync(dir)).toHaveLength(1);
  expect((await send("")).status).toBe(400);
  expect((await send("?name=..%2Fa")).status).toBe(400);
  const json = { headers: { "Content-Type": "application/json" }, body: "{}" };
  expect((await send("?name=a", json)).status).toBe(400);
  await server.close();
  await testServer({ dataDir: server.dataDir });
  expect(fs.readdirSync(dir)).toEqual([]);
});

it("leaves nothing of a file that did not arrive", async () => {
  const { services, dataDir } = await testServer();
  const { uploads } = services;
  const cut = new Readable({ read() {} });
  const receiving = uploads.receive("u_1", "a", cut, undefined);
  cut.push("half");
  cut.destroy(new Error("gone"));
  await expect(receiving).rejects.toMatchObject({ code: "bad_request" });
  await expect(
    uploads.receive("u_1", "a", Readable.from([]), 1e15),
  ).rejects.toMatchObject({ code: "too_large" });
  expect(fs.readdirSync(path.join(dataDir, "uploads"))).toEqual([]);

  const { id } = await uploads.receive("u_1", "a", Readable.from(["x"]), 1);
  expect(uploads.get(id, "u_1").size).toBe(1);
  expect(() => uploads.get(id, "u_2")).toThrow("There is no such file");
});
