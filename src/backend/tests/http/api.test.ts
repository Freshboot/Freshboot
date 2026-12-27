import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { z } from "zod";
import { version } from "../../config.ts";
import { createApp } from "../../http/app.ts";
import type { describeApi } from "../../http/openapi.ts";
import { pageOfList } from "../../http/paging.ts";
import { defineRoute } from "../../http/route.ts";
import { openGate, testServer } from "../lib/server.ts";

it("says it is up", async () => {
  const { url } = await testServer();
  const response = await fetch(`${url}/api/v1/health`);
  expect(await response.json()).toEqual({ status: "ok", version });
});

it("answers every problem in the same shape", async () => {
  const { url } = await testServer();
  const ask = async (path: string) => {
    const response = await fetch(url + path);
    return { status: response.status, body: await response.json() };
  };
  expect(await ask("/api/v1/nothing")).toEqual({
    status: 404,
    body: { error: { code: "not_found", message: "There is no such route" } },
  });
  expect(await ask("/api/v1/hosts/none")).toEqual({
    status: 404,
    body: { error: { code: "not_found", message: "There is no such host" } },
  });
  expect(await ask("/api/v1/hosts?limit=0")).toMatchObject({
    status: 400,
    body: { error: { code: "bad_request" } },
  });
});

it("checks what goes in and what comes out", async () => {
  const route = defineRoute({
    method: "POST",
    path: "/api/v1/health",
    tag: "Test",
    summary: "Adds one",
    body: z.object({ number: z.number() }),
    response: z.object({ number: z.number() }),
    handle: ({ body }) => {
      if (body.number > 100) throw new Error("a secret detail");
      const answer = { number: body.number + 1, secret: "stays here" };
      return answer;
    },
  });
  const server = http.createServer(
    createApp({
      routes: [route],
      rules: { "POST /api/v1/health": { access: "public" } },
      gate: openGate,
      ui: null,
    }),
  );
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  onTestFinished(() => void server.close());
  const { port } = server.address() as AddressInfo;
  const send = async (body: string) => {
    const response = await fetch(`http://127.0.0.1:${port}/api/v1/health`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body,
    });
    return { status: response.status, body: await response.json() };
  };
  expect(await send('{"number":1}')).toEqual({
    status: 200,
    body: { number: 2 },
  });
  expect(await send('{"number":"1"}')).toMatchObject({
    status: 400,
    body: { error: { message: expect.stringMatching(/^body\.number: /) } },
  });
  expect(await send("{")).toMatchObject({ status: 400 });
  expect(
    await send(`{"number":1,"more":"${"x".repeat(2_000_000)}"}`),
  ).toMatchObject({ status: 413, body: { error: { code: "too_large" } } });
  expect(await send('{"number":101}')).toEqual({
    status: 500,
    body: {
      error: {
        code: "internal",
        message: "Something went wrong on the server",
      },
    },
  });
});

it("serves the page for every path but not for missing files", async () => {
  // A folder with a dot must work too, that is where some people install.
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), "freshboot-"));
  const ui = path.join(parent, ".hidden/ui");
  fs.mkdirSync(ui, { recursive: true });
  fs.writeFileSync(path.join(ui, "index.html"), "the page");
  onTestFinished(() => fs.rmSync(parent, { recursive: true }));
  const app = createApp({
    routes: [],
    rules: {},
    gate: openGate,
    ui,
  });
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  onTestFinished(() => void server.close());
  const { port } = server.address() as AddressInfo;
  const get = async (at: string) => {
    const response = await fetch(`http://127.0.0.1:${port}${at}`);
    return [response.status, await response.text()];
  };
  expect(await get("/")).toEqual([200, "the page"]);
  expect(await get("/machines/m_1")).toEqual([200, "the page"]);
  expect(await get("/systems/ubuntu-26.04")).toEqual([200, "the page"]);
  expect((await get("/assets/old.js"))[0]).toBe(404);
  expect((await get("/api/v1/none"))[0]).toBe(404);
});

it("gives lists in pages", () => {
  const all = ["a", "b", "c", "d"].map((id) => ({ id }));
  const first = pageOfList(all, { limit: 2 });
  expect(first).toEqual({ items: [{ id: "a" }, { id: "b" }], next: "b" });
  const second = pageOfList(all, { limit: 2, cursor: "b" });
  expect(second).toEqual({ items: [{ id: "c" }, { id: "d" }], next: null });
  expect(() => pageOfList(all, { limit: 2, cursor: "x" })).toThrow("cursor");
});

it("describes itself", async () => {
  const { url } = await testServer();
  const response = await fetch(`${url}/api/v1/openapi.json`);
  const api = (await response.json()) as ReturnType<typeof describeApi>;
  // The docs are made from this file. "npm run openapi" writes it again.
  await expect(`${JSON.stringify(api, null, 2)}\n`).toMatchFileSnapshot(
    "../../../../openapi.json",
  );
  expect(api.openapi).toBe("3.1.0");
  expect(Object.keys(api.paths)).toContain("/api/v1/hosts/{id}");
  const operations = Object.values(api.paths).flatMap(
    (path) => Object.values(path) as { operationId: string }[],
  );
  const ids = operations.map(({ operationId }) => operationId);
  expect(ids).toContain("getHosts");
  expect(ids).toContain("getHostsId");
  expect(new Set(ids).size).toBe(ids.length);
  expect(api.paths["/api/v1/hosts/{id}"]?.get).toMatchObject({
    parameters: [
      {
        name: "id",
        in: "path",
        required: true,
        schema: { type: "string", pattern: "^[A-Za-z0-9_-]{1,64}$" },
      },
    ],
  });
});
