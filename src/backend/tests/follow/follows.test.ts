import fs from "node:fs";
import path from "node:path";
import { describe, expect, test } from "vitest";
import type { Build } from "../../../types/apps.ts";
import type { Follow, Notice } from "../../../types/follow.ts";
import { Problem } from "../../http/errors.ts";
import { debian, person, playHost } from "../lib/machines.ts";
import { testServer, type TestServer } from "../lib/server.ts";
import { site } from "../lib/web.ts";

const deb = fs.readFileSync(
  path.join(import.meta.dirname, "../apps/fixtures/files/hello.deb"),
);

interface FakeAsset {
  name: string;
  digest: string;
  at: string;
  state?: string;
}
interface FakeRelease {
  tag: string;
  published: string;
  assets: FakeAsset[];
}

const now = () => new Date().toISOString();
const HOUR = 3_600_000;
const ago = (hours: number) =>
  new Date(Date.now() - hours * HOUR).toISOString();
const debOf = (version: string, at = now()): FakeAsset => ({
  name: `hello_${version}.deb`,
  digest: `sha256:${version}`,
  at,
});
const release = (tag: string, published = now()): FakeRelease => ({
  tag,
  published,
  assets: [debOf(tag.slice(1), published)],
});

/** A GitHub whose releases the test changes. */
async function forge(first: FakeRelease[] = [release("v1.0.0", ago(48))]) {
  const state = {
    releases: first,
    /** Answers every request with this status instead. */
    status: null as number | null,
    headers: {} as Record<string, string>,
    /** The repo was renamed to this. */
    movedTo: null as string | null,
    tokens: [] as (string | undefined)[],
  };
  const at: string = await site((req, res) => {
    const url = req.url ?? "";
    state.tokens.push(req.headers.authorization);
    if (state.status !== null) {
      return void res.writeHead(state.status, state.headers).end("{}");
    }
    if (url.includes("/download/")) return void res.end(deb);
    if (state.movedTo && url.startsWith("/repos/o/hello/")) {
      return void res.writeHead(301, { Location: "/repositories/7" }).end();
    }
    const repo = state.movedTo ?? "o/hello";
    const all = state.releases.map((one) => ({
      tag_name: one.tag,
      published_at: one.published,
      html_url: `${at}/${repo}/releases/tag/${one.tag}`,
      assets: one.assets.map((asset) => ({
        name: asset.name,
        size: deb.length,
        url: `${at}/api/download/${asset.name}`,
        browser_download_url: `${at}/download/${asset.name}`,
        digest: asset.digest,
        state: asset.state ?? "uploaded",
        updated_at: asset.at,
      })),
    }));
    res.end(JSON.stringify(all));
  });
  return { at, state };
}

async function setup(first?: FakeRelease[]) {
  const fake = await forge(first);
  const server = await testServer({ githubApi: fake.at });
  await server.ask("PATCH /settings", {
    body: { "links.allow": ["127.0.0.1"] },
  });
  // The app has to exist, an uploaded build makes it.
  const me = person(server);
  const { body: upload } = await server.ask("POST /app-uploads", {
    body: { name: "hello.deb", size: deb.length },
  });
  await fetch(`${server.url}/api/v1/app-uploads/${upload.id}?offset=0`, {
    method: "PUT",
    headers: { "Content-Type": "application/octet-stream" },
    body: new Uint8Array(deb),
  });
  const start: Build = await me.must("POST /builds", {
    uploads: [upload.id],
  });
  const app = start.app.id;
  const { follows, builds } = server.services;

  const follow = async (more: object = {}): Promise<Follow> => {
    const answer = await me.must(`PUT /apps/${app}/follow`, {
      link: "github.com/o/hello",
      ...more,
    });
    return answer.follow;
  };
  /** A later look, with the builds it made finished. */
  const check = async (laterMs = 0) => {
    follows.now = () => Date.now() + laterMs;
    await follows.check(app);
    for (const build of await list()) await builds.fetching.settled(build.id);
    await new Promise((resolve) => setImmediate(resolve));
    return (await me.must(`GET /apps/${app}/follow`)).follow as Follow;
  };
  /** The builds the follow made. */
  const list = async (): Promise<Build[]> => {
    const { items } = await me.must(`GET /apps/${app}/builds`);
    return (items as Build[]).filter(({ source }) => source.kind === "github");
  };
  const notices = async (): Promise<Notice[]> =>
    (await me.must("GET /notices")).items;
  return { ...fake, server, me, app, follow, check, list, notices };
}

const tags = (builds: Build[]) =>
  builds
    .map(({ source }) => (source.kind === "upload" ? "" : source))
    .map((source) => (source as { tag: string }).tag)
    .sort();

describe("following a repo", () => {
  test("takes the newest release at once and the next one later", async () => {
    const { follow, check, list, notices, state } = await setup([
      release("v1.1.0", ago(24)),
      release("v1.0.0", ago(48)),
    ]);
    expect(await follow()).toMatchObject({
      provider: "github",
      repo: "o/hello",
      error: null,
      latest: { tag: "v1.1.0" },
    });
    await check();
    expect(tags(await list())).toEqual(["v1.1.0"]);
    expect((await notices()).map(({ kind }) => kind)).toEqual(["new_build"]);

    state.releases.unshift(release("v1.2.0"));
    expect((await check()).waiting).toEqual(["v1.2.0"]);
    expect((await check(3 * 60_000)).waiting).toEqual([]);
    await check(HOUR);
    expect(tags(await list())).toEqual(["v1.1.0", "v1.2.0"]);
  });

  test("makes one build of files that come over minutes", async () => {
    const { follow, check, list, state } = await setup();
    await follow();
    const late = release("v2.0.0");
    late.assets = [{ ...debOf("2.0.0"), state: "starter" }];
    state.releases.unshift(late);
    await check();
    await check(3 * 60_000);
    expect(tags(await list())).toEqual(["v1.0.0"]);

    late.assets = [debOf("2.0.0")];
    await check(4 * 60_000);
    // Another file before the two looks were far enough apart.
    late.assets.push({ ...debOf("2.0.0"), name: "hello_2.0.0_arm64.deb" });
    await check(5 * 60_000);
    await check(6 * 60_000);
    expect(tags(await list())).toEqual(["v1.0.0"]);

    await check(8 * 60_000);
    await check(20 * 60_000);
    const builds = await list();
    expect(tags(builds)).toEqual(["v1.0.0", "v2.0.0"]);
    const made = builds.find(({ version }) => version?.includes("2.0.0"));
    expect(made).toMatchObject({ state: "ready" });
    expect(made?.files).toHaveLength(2);
  });

  test("changes the build of a release no test used, else adds one", async () => {
    const { follow, check, list, me, server, state, notices } = await setup();
    await playHost().connect(server);
    await follow();
    await check();
    const [first] = await list();

    const [one] = state.releases;
    one!.assets = [{ ...debOf("1.0.0"), digest: "sha256:fixed" }];
    await check();
    await check(3 * 60_000);
    let builds = await list();
    expect(builds.map(({ id }) => id)).toEqual([first?.id]);

    await me.must("POST /tests", {
      name: "Uses it",
      build: first?.id,
      systems: [{ system: "debian-13" }],
    });
    one!.assets = [{ ...debOf("1.0.0"), digest: "sha256:again" }];
    await check(HOUR * 2);
    await check(HOUR * 2 + 3 * 60_000);
    builds = await list();
    expect(builds).toHaveLength(2);
    expect((await notices()).map(({ kind }) => kind)).toContain(
      "release_changed",
    );
  });

  test("keeps the token to itself", async () => {
    const { follow, me, app, server, state } = await setup();
    const token = `ghp_${"b".repeat(36)}`;
    const followed = await follow({ token });
    expect(followed.tokenSet).toBe(true);
    expect(state.tokens.filter(Boolean)).toContain(`Bearer ${token}`);
    const all = [
      await me.must(`GET /apps/${app}/follow`),
      await me.must("GET /audit"),
      await me.must(`GET /apps/${app}`),
    ];
    expect(JSON.stringify(all)).not.toContain(token);
    const row = server.services.db.$client
      .prepare("SELECT token FROM follows")
      .get() as { token: unknown };
    expect(String(row.token)).not.toContain("ghp_");

    // Left out means kept, null means taken away.
    expect((await follow({ minutes: 30 })).tokenSet).toBe(true);
    expect((await follow({ token: null })).tokenSet).toBe(false);
  });

  test("says when the token is bad and slows down", async () => {
    const { follow, check, me, app, state, notices } = await setup();
    state.status = 401;
    const refused = await me.ask(`PUT /apps/${app}/follow`, {
      link: "github.com/o/hello",
      token: "wrong-token",
    });
    expect(refused.status).toBe(400);
    expect(refused.body.error.message).toBe("GitHub did not take your token");

    state.status = null;
    await follow();
    state.status = 500;
    let followed!: Follow;
    for (let i = 0; i < 5; i++) followed = await check();
    expect(followed).toMatchObject({
      failures: 5,
      error: "GitHub answers 500",
    });
    const wait = Date.parse(followed.nextAt!) - Date.now();
    expect(wait).toBeGreaterThan(45 * 60_000);
    expect((await notices()).map(({ kind }) => kind)).toContain(
      "follow_failing",
    );
  });

  test("waits out a rate limit without counting it", async () => {
    const { follow, check, state } = await setup();
    await follow();
    state.status = 429;
    state.headers = { "retry-after": "7200" };
    const followed = await check();
    expect(followed.failures).toBe(0);
    expect(followed.error).toContain("GitHub says to wait");
    expect(Date.parse(followed.nextAt!)).toBeGreaterThan(Date.now() + HOUR);
    const before = state.tokens.length;
    await check();
    expect(state.tokens).toHaveLength(before);
  });

  test("goes along when the repo moves", async () => {
    const { follow, check, state } = await setup();
    await follow();
    state.movedTo = "new-owner/hello";
    expect(await check()).toMatchObject({
      repo: "new-owner/hello",
      message: "The repo moved to new-owner/hello",
      error: null,
    });
  });

  test("stops and leaves the builds", async () => {
    const { follow, check, list, me, app } = await setup();
    await follow();
    await check();
    expect((await me.must(`GET /apps/${app}`)).follow).toEqual({
      repo: "o/hello",
      failing: false,
    });
    expect(await me.must(`DELETE /apps/${app}/follow`)).toEqual({
      follow: null,
    });
    expect(await list()).toHaveLength(1);
  });
});

describe("a follow with a test", () => {
  async function start(launch: () => unknown) {
    const all = await setup();
    const host = playHost({
      systems: [debian],
      answers: {
        "machine.install": () => ({
          exitCode: 0,
          apps: [{ id: "hello", name: "Hello" }],
        }),
        "machine.launch": launch,
      },
    });
    await host.connect(all.server);
    const sent: { headers: object; body: Record<string, unknown> }[] = [];
    const hook = await site((req, res) => {
      const parts: Buffer[] = [];
      req.on("data", (part: Buffer) => parts.push(part));
      req.on("end", () => {
        sent.push({
          headers: req.headers,
          body: JSON.parse(Buffer.concat(parts).toString()),
        });
        res.end();
      });
    });
    await all.me.must(`PUT /apps/${all.app}/webhook`, {
      url: `${hook}/secret-part`,
      format: "json",
    });
    await all.follow({ test: { systems: ["debian-13"], minutes: 20 } });
    await all.check();
    const events = async (server: TestServer) => {
      await server.services.notify.settled();
      return sent.map(({ body }) => body.event);
    };
    return { ...all, sent, events };
  }

  test("opens one, records it and sends the webhook", async () => {
    const { server, me, app, sent, events } = await start(() => ({
      outcome: "opened",
    }));
    await expect
      .poll(() => events(server))
      .toEqual(["new_build", "test_ready"]);
    const { items } = await me.must("GET /tests");
    expect(items).toHaveLength(1);
    const test = await me.must(`GET /tests/${items[0].id}`);
    expect(test).toMatchObject({ name: "Hello Tool 1.0.0" });
    expect(test.machines[0].app).toMatchObject({ version: "1.0.0" });
    expect(sent[1]?.body).toMatchObject({ test: test.id, app: { id: app } });
    const hook = (await me.must(`GET /apps/${app}/webhook`)).webhook;
    expect(hook).toMatchObject({ format: "json", error: null });
    expect(JSON.stringify(hook)).not.toContain("secret-part");
  });

  test("says when the app did not open", async () => {
    const { server, events } = await start(
      () => new Problem("internal", "it broke"),
    );
    await expect
      .poll(() => events(server))
      .toEqual(["new_build", "test_failed"]);
  });
});
