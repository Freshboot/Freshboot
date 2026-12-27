import fs from "node:fs";
import type http from "node:http";
import path from "node:path";
import { describe, expect, test } from "vitest";
import {
  findLink,
  providers,
  RateLimited,
  type ProviderKind,
  type Repo,
} from "../../apps/providers/index.ts";
import { site } from "../lib/web.ts";

/** Real answers, recorded and cut short. */
const recorded = (name: string) =>
  fs.readFileSync(
    path.join(import.meta.dirname, "fixtures", `${name}.json`),
    "utf8",
  );

const ask = { allow: ["127.0.0.1"], own: [], token: null };

const repoAt = (kind: ProviderKind, at: string): Repo => ({
  kind,
  base: at,
  api: at,
  path: "o/tool",
});

const answering = (
  status: number,
  headers: Record<string, string> = {},
  body = "[]",
) =>
  site((_req, res) => {
    res.writeHead(status, headers).end(body);
  });

describe("recorded answers", () => {
  test.each([
    ["github", "github", "v0.9.1", "checksums.txt"],
    ["gitea", "gitea", null, null],
    ["forgejo", "codeberg", "v6.4", null],
    ["gitlab", "gitlab", "v1.141.0", "glab_1.141.0_windows_amd64.zip"],
  ] as const)("of %s are read", async (kind, file, tag, asset) => {
    const at = await answering(200, {}, recorded(file));
    const list = await providers[kind].list(repoAt(kind, at), ask, null);
    const [newest] = list?.releases ?? [];
    expect(newest?.publishedAt).toMatch(/^\d{4}-\d\d-\d\dT.*Z$/);
    expect(newest?.assets.length).toBeGreaterThan(0);
    if (tag) expect(newest?.tag).toBe(tag);
    const names = newest?.assets.map(({ name }) => name);
    if (asset) expect(names).toContain(asset);
    for (const one of newest?.assets ?? []) {
      expect(one.version).not.toBe("");
      expect(one.url).toMatch(/^https:/);
    }
  });

  test("of GitLab packages add files to a release", async () => {
    const at = await site((req, res) => {
      const url = req.url ?? "";
      if (url.includes("/package_files")) {
        return void res.end(recorded("gitlab-package-files"));
      }
      res.end(
        url.includes("package_version=1.141.0")
          ? recorded("gitlab-packages")
          : "[]",
      );
    });
    const release = {
      tag: "v1.141.0",
      notes: "",
      prerelease: null,
      publishedAt: null,
      assets: [],
    };
    const assets = await providers.gitlab.assets(
      repoAt("gitlab", at),
      release,
      ask,
    );
    const deb = assets.find(({ name }) => name.endsWith(".deb"));
    expect(deb).toMatchObject({
      size: 20156684,
      url: `${at}/projects/o%2Ftool/packages/generic/glab/1.141.0/glab_1.141.0_linux_ppc64le.deb`,
    });
    expect(deb?.version).toMatch(/^216c06b1/);
  });
});

describe("asking", () => {
  test("is free when nothing changed", async () => {
    const seen: (string | undefined)[] = [];
    const at = await site((req, res) => {
      seen.push(req.headers["if-none-match"]);
      if (req.headers["if-none-match"] === '"abc"') {
        return void res.writeHead(304).end();
      }
      res.writeHead(200, { ETag: '"abc"' }).end("[]");
    });
    const repo = repoAt("github", at);
    const first = await providers.github.list(repo, ask, null);
    expect(
      await providers.github.list(repo, ask, first?.validator ?? null),
    ).toBeNull();
    expect(seen).toEqual([undefined, '"abc"']);
  });

  test("waits when the server says so", async () => {
    const at = await answering(403, {
      "x-ratelimit-remaining": "0",
      "x-ratelimit-reset": "2000000000",
    });
    const error = await providers.github
      .list(repoAt("github", at), ask, null)
      .catch((thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(RateLimited);
    expect(error).toMatchObject({ until: 2_000_000_000_000 });

    const later = await answering(429, { "retry-after": "60" });
    await expect(
      providers.gitlab.list(repoAt("gitlab", later), ask, null),
    ).rejects.toThrow("GitLab says to wait a while");

    const low = await answering(200, { ratelimit: '"baseline";r=2;t=600' });
    const list = await providers.forgejo.list(
      repoAt("forgejo", low),
      ask,
      null,
    );
    expect(list?.pauseUntil).toBeGreaterThan(Date.now() + 500_000);
  });

  test("says when a token is bad or missing", async () => {
    const at = await answering(401);
    const repo = repoAt("gitea", at);
    await expect(providers.gitea.list(repo, ask, null)).rejects.toThrow(
      "Gitea wants a token",
    );
    await expect(
      providers.gitea.list(repo, { ...ask, token: "wrong-token" }, null),
    ).rejects.toThrow("Gitea did not take your token");
  });

  test("sees that a repo moved", async () => {
    const at: string = await site((req, res) => {
      if (req.url?.startsWith("/repos/o/tool/")) {
        return void res.writeHead(301, { Location: "/repositories/7" }).end();
      }
      res.end(
        JSON.stringify([
          {
            tag_name: "v1",
            html_url: `${at}/new-owner/tool/releases/tag/v1`,
            assets: [],
          },
        ]),
      );
    });
    const list = await providers.github.list(repoAt("github", at), ask, null);
    expect(list?.movedTo).toBe("new-owner/tool");
  });
});

describe("a link to a server of your own", () => {
  const where = { ...ask, githubApi: "http://127.0.0.1:9" };
  const server = (answers: Record<string, [number, object]>) =>
    site((req: http.IncomingMessage, res) => {
      const [status, body] = answers[req.url ?? ""] ?? [404, {}];
      res.writeHead(status).end(JSON.stringify(body));
    });

  test.each([
    ["forgejo", { "/api/v1/version": [200, { version: "12.0.0+gitea-1.22" }] }],
    ["gitea", { "/api/v1/version": [200, { version: "1.25.0" }] }],
    ["gitlab", { "/api/v4/version": [401, { message: "401 Unauthorized" }] }],
    ["github", { "/api/v3/meta": [200, { installed_version: "3.19.0" }] }],
  ] as const)("is found to be %s", async (kind, answers) => {
    const at = await server(
      answers as unknown as Record<string, [number, object]>,
    );
    const page = kind === "gitlab" ? "o/tool/-/releases" : "o/tool/releases";
    const found = await findLink(new URL(`${at}/${page}`), where);
    expect(found?.repo).toMatchObject({ kind, base: at, path: "o/tool" });
  });

  test("of a server without releases is none", async () => {
    const at = await server({});
    expect(await findLink(new URL(`${at}/o/tool`), where)).toBeNull();
  });
});
