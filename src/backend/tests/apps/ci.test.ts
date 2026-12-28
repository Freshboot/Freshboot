import fs from "node:fs";
import path from "node:path";
import { eq } from "drizzle-orm";
import { describe, expect, test } from "vitest";
import type { Build } from "../../../types/apps.ts";
import { expireBuilds } from "../../apps/expire.ts";
import { builds } from "../../apps/tables.ts";
import { DAY_MS } from "../../auth/sessions.ts";
import { playHost } from "../lib/machines.ts";
import { testServer, type TestServer } from "../lib/server.ts";

const deb = fs.readFileSync(
  path.join(import.meta.dirname, "fixtures/files/hello.deb"),
);

async function upload(server: TestServer): Promise<string> {
  const { body } = await server.ask("POST /app-uploads", {
    body: { name: "hello.deb", size: deb.length },
  });
  await fetch(`${server.url}/api/v1/app-uploads/${body.id}?offset=0`, {
    method: "PUT",
    headers: { "Content-Type": "application/octet-stream" },
    body: new Uint8Array(deb),
  });
  return body.id;
}

async function add(server: TestServer, more: object = {}) {
  return server.ask("POST /builds", {
    body: { uploads: [await upload(server)], name: "Hello", ...more },
  });
}

const run = (pullRequest: number | null, more: object = {}) => ({
  repo: "octo/hello",
  pullRequest,
  branch: "fix-thing",
  commit: "0123456789abcdef0123456789abcdef01234567",
  author: "octocat",
  url: "https://github.com/octo/hello/pull/1",
  ...more,
});

async function numbers(server: TestServer, app: string): Promise<number[]> {
  const { body } = await server.ask(`GET /apps/${app}/builds`);
  return (body.items as Build[]).map(({ number }) => number);
}

const ageOf = (server: TestServer, id: string, days: number) =>
  server.services.db
    .update(builds)
    .set({ createdAt: new Date(Date.now() - days * DAY_MS).toISOString() })
    .where(eq(builds.id, id))
    .run();

const expire = (server: TestServer) => expireBuilds(server.services);

describe("builds from CI", () => {
  test("say where they came from", async () => {
    const server = await testServer();
    const { status, body } = await add(server, { ci: run(12) });
    expect(status).toBe(200);
    expect(body.ci).toEqual(run(12));
    expect((await add(server)).body.ci).toBeNull();
    const sparse = await add(server, { ci: { repo: "octo/hello" } });
    expect(sparse.body.ci).toEqual({
      repo: "octo/hello",
      pullRequest: null,
      branch: null,
      commit: null,
      author: null,
      url: null,
    });
  });

  test("refuse what a fork could use against a person", async () => {
    const server = await testServer();
    for (const ci of [
      run(12, { url: "javascript:alert(1)" }),
      run(12, { branch: "evil\u202Egnp.exe" }),
      run(12, { author: "two\nlines" }),
      run(12, { commit: "HEAD; rm -rf /" }),
      run(0),
      run(12, { extra: true }),
    ]) {
      expect((await add(server, { ci })).status).toBe(400);
    }
  });

  test("keep names and versions free of hidden characters", async () => {
    const server = await testServer();
    const { body } = await add(server, {
      name: "Hel\u202Elo",
      version: "1.0\u0007\u200B",
    });
    expect(body).toMatchObject({ version: "1.0", app: { name: "Hello" } });
  });

  test("keep only the newest of each pull request", async () => {
    const server = await testServer();
    const { body: release } = await add(server, { version: "1.0" });
    await add(server, { ci: run(12) });
    await add(server, { ci: run(13) });
    await add(server, { ci: run(12) });
    // A branch or a tag is an ordinary build.
    await add(server, { ci: run(null) });
    await add(server, { ci: run(12, { repo: "Octo/Hello" }) });
    const app = release.app.id;
    expect(await numbers(server, app)).toEqual([6, 5, 3, 1]);

    const view = await server.ask(`GET /apps/${app}`);
    expect(view.body.newest.number).toBe(5);
  });

  test("do not count for the builds an app keeps", async () => {
    const server = await testServer();
    const { body } = await add(server);
    const app = body.app.id;
    await server.ask(`PATCH /apps/${app}`, { body: { keepBuilds: 1 } });
    await add(server, { ci: run(12) });
    await add(server, { ci: run(13) });
    expect(await numbers(server, app)).toEqual([3, 2, 1]);
    await add(server);
    expect(await numbers(server, app)).toEqual([4, 3, 2]);
  });

  test("end the fresh link of the build they replace", async () => {
    const server = await testServer();
    await playHost().connect(server);
    const { body: first } = await add(server, { ci: run(12) });
    const share = () =>
      server.ask("GET /shares").then(({ body }) => body.items.length);
    const made = await server.ask("POST /shares", {
      body: { kind: "fresh", build: first.id, systems: ["debian-13"] },
    });
    expect(made.status).toBe(200);
    expect(await share()).toBe(1);
    await add(server, { ci: run(12) });
    expect(await share()).toBe(0);
  });

  test("go some days after the last push", async () => {
    const server = await testServer();
    const { body: release } = await add(server);
    const { body: quiet } = await add(server, { ci: run(12) });
    const { body: busy } = await add(server, { ci: run(13) });
    const app = release.app.id;
    ageOf(server, release.id, 100);
    ageOf(server, quiet.id, 15);
    ageOf(server, busy.id, 13);
    expire(server);
    expect(await numbers(server, app)).toEqual([3, 1]);
    const audit = await server.ask("GET /audit?action=build.deleted");
    expect(audit.body.items[0].details).toMatchObject({
      number: 2,
      reason: "age",
    });

    await server.ask("PATCH /settings", {
      body: { "apps.pullRequestDays": 1 },
    });
    expire(server);
    expect(await numbers(server, app)).toEqual([1]);
  });

  test("stay while a test with open machines uses them", async () => {
    const server = await testServer();
    await playHost().connect(server);
    const { body: build } = await add(server, { ci: run(12) });
    const test = await server.ask("POST /tests", {
      body: {
        name: "Try it",
        build: build.id,
        systems: [{ system: "debian-13" }],
      },
    });
    expect(test.status).toBe(200);
    ageOf(server, build.id, 30);
    expire(server);
    await add(server, { ci: run(12) });
    expect(await numbers(server, build.app.id)).toEqual([2, 1]);
    await server.ask(`POST /tests/${test.body.id}/close`);
    await expect
      .poll(async () => {
        expire(server);
        return numbers(server, build.app.id);
      })
      .toEqual([2]);
  });
});
