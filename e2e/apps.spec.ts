import type { Page } from "@playwright/test";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import type { App, Build } from "../src/types/apps.ts";
import type { Operation, TimelineEntry } from "../src/types/tests.ts";
import { client } from "./lib/client.ts";
import { expect, test } from "./lib/stack.ts";

const files = path.join(
  import.meta.dirname,
  "../src/backend/tests/apps/fixtures/files",
);
const fixture = (name: string) => fs.readFileSync(path.join(files, name));

/** A web server on this computer that answers as the test says. */
async function serve(handle: http.RequestListener) {
  const server = http.createServer(handle);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    close() {
      server.closeAllConnections();
      server.close();
    },
  };
}

/** Links to this computer are refused until an admin allows the address. */
const allowHere = (url: string) =>
  client(url).call("PATCH", "/settings", { "links.allow": ["127.0.0.1"] });

async function addLink(page: Page, link: string) {
  await page.goto("/apps");
  await page.getByRole("button", { name: "Add app" }).first().click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Link", { exact: true }).fill(link);
  await dialog.getByRole("button", { name: "Add", exact: true }).click();
  return dialog;
}

/** The build of the app the page went to, once nothing is left to fetch. */
async function addedBuild(page: Page, url: string): Promise<Build> {
  await expect(page).toHaveURL(/\/apps\/[^/]+$/);
  const id = new URL(page.url()).pathname.split("/").at(-1);
  const builds = async () => {
    const { items } = await client(url).call<{ items: Build[] }>(
      "GET",
      `/apps/${id}/builds`,
    );
    return items;
  };
  await expect.poll(async () => (await builds())[0]?.state).toBe("ready");
  return (await builds())[0]!;
}

/** Opens a test of the build and waits until the app is there. */
async function opensOnDebian(url: string, build: Build) {
  const api = client(url);
  const opened = await api.call<{ id: string }>("POST", "/tests", {
    name: "Opens",
    build: build.id,
    systems: [{ system: "debian-13" }],
  });
  const launched = async () => {
    const { items } = await api.call<{ items: TimelineEntry[] }>(
      "GET",
      `/tests/${opened.id}/timeline?limit=200`,
    );
    const id = items.find(({ operation }) => operation?.kind === "launch")
      ?.operation?.id;
    return id && api.call<Operation>("GET", `/operations/${id}`);
  };
  await expect
    .poll(launched)
    .toMatchObject({ state: "done", result: { outcome: "opened" } });
}

test("a dropped file becomes a build that opens", async ({ page, stack }) => {
  await page.goto("/apps");
  await expect(page.getByText("No apps yet")).toBeVisible();
  const data = await page.evaluateHandle(
    (bytes) => {
      const transfer = new DataTransfer();
      transfer.items.add(new File([new Uint8Array(bytes)], "hello.deb"));
      return transfer;
    },
    Array.from(fixture("hello.deb")),
  );
  const zone = page.locator('[data-slot="drop-zone"]').first();
  await zone.dispatchEvent("dragover", { dataTransfer: data });
  await zone.dispatchEvent("drop", { dataTransfer: data });

  const dialog = page.getByRole("dialog");
  await expect(dialog.getByText("hello.deb")).toBeVisible();
  await dialog.getByRole("button", { name: "Add", exact: true }).click();

  const build = await addedBuild(page, stack.url);
  await expect(
    page.getByRole("heading", { name: "Build 1.2.3" }),
  ).toBeVisible();
  await opensOnDebian(stack.url, build);

  await page.getByRole("button", { name: "New test" }).last().click();
  await expect(page).toHaveURL(new RegExp(`/tests/new\\?build=${build.id}$`));
});

test("an upload that was cut goes on", async ({ page, stack }) => {
  const offsets: number[] = [];
  let cut = false;
  await page.route("**/api/v1/app-uploads/*?offset=*", async (route) => {
    const offset = Number(
      new URL(route.request().url()).searchParams.get("offset"),
    );
    offsets.push(offset);
    if (offset > 0 && !cut) {
      cut = true;
      return route.abort("connectionreset");
    }
    return route.continue();
  });
  await page.goto("/apps");
  await page.getByRole("button", { name: "Add app" }).first().click();
  const dialog = page.getByRole("dialog");
  // More than one piece.
  const size = 12 * 1024 * 1024;
  await dialog.locator('input[type="file"]').setInputFiles({
    name: "tool.AppImage",
    mimeType: "application/octet-stream",
    buffer: Buffer.concat([fixture("hello.AppImage")], size),
  });
  await dialog.getByRole("button", { name: "Add", exact: true }).click();

  const build = await addedBuild(page, stack.url);
  expect(build.files).toMatchObject([{ name: "tool.AppImage", size }]);
  const piece = 8 * 1024 * 1024;
  expect(offsets).toEqual([0, piece, piece]);
});

test("a direct link is downloaded and opens", async ({ page, stack }) => {
  const site = await serve((req, res) => {
    if (req.url === "/away") {
      return void res
        .writeHead(302, { Location: "http://192.168.1.1/app.deb" })
        .end();
    }
    res.writeHead(200, {
      "Content-Type": "application/octet-stream",
      "Content-Disposition": 'attachment; filename="hello.deb"',
    });
    res.end(fixture("hello.deb"));
  });
  try {
    await allowHere(stack.url);
    const refused = await addLink(page, `${site.url}/away`);
    await expect(refused.getByRole("alert")).toContainText("private address");

    await addLink(page, `${site.url}/download`);
    const build = await addedBuild(page, stack.url);
    expect(build.source.kind).toBe("link");
    expect(build.files).toMatchObject([{ name: "hello.deb" }]);
    await opensOnDebian(stack.url, build);
  } finally {
    site.close();
  }
});

test("a web address opens in the browser", async ({ page, stack }) => {
  const site = await serve((_, res) => {
    res.writeHead(200, { "Content-Type": "text/html" });
    res.end("<!doctype html><title>Demo</title>");
  });
  try {
    await allowHere(stack.url);
    await addLink(page, `${site.url}/demo`);
    const build = await addedBuild(page, stack.url);
    expect(build).toMatchObject({ url: `${site.url}/demo`, files: [] });
    await opensOnDebian(stack.url, build);
    const { items } = await client(stack.url).call<{ items: App[] }>(
      "GET",
      "/apps",
    );
    expect(items).toHaveLength(1);
  } finally {
    site.close();
  }
});

test("builds of pull requests are kept apart", async ({ page, stack }) => {
  const api = client(stack.url);
  const add = async (input: object) => {
    const content = fixture("hello.deb");
    const upload = await api.call<{ id: string }>("POST", "/app-uploads", {
      name: "hello.deb",
      size: content.length,
    });
    await api.call("PUT", `/app-uploads/${upload.id}?offset=0`, content);
    return api.call<Build>("POST", "/builds", {
      uploads: [upload.id],
      name: "Hello",
      ...input,
    });
  };
  const own = await add({ version: "1.0.0" });
  const pull = (commit: string) =>
    add({
      version: `pr7-${commit}`,
      ci: {
        repo: "someone/hello",
        pullRequest: 7,
        branch: "fix-crash",
        commit,
        author: "someone",
        url: "https://github.com/someone/hello/pull/7",
      },
    });
  await pull("abc1234");
  await pull("def5678");

  await page.goto(`/apps/${own.app.id}`);
  // The app's own build stays the one that shows, not the newer ones.
  await expect(
    page.getByRole("heading", { name: "Build 1.0.0" }),
  ).toBeVisible();
  await expect(page.getByText("Pull requests")).toBeVisible();
  await page.getByRole("button", { name: /^#7/ }).click();
  await expect(
    page.getByRole("heading", { name: "Build pr7-def5678" }),
  ).toBeVisible();
  await expect(page.getByRole("link", { name: "#7" })).toHaveAttribute(
    "href",
    "https://github.com/someone/hello/pull/7",
  );
  await expect(page.getByText("fix-crash").last()).toBeVisible();
  await expect(page.getByText("abc1234")).toHaveCount(0);
});

/** A GitHub with one release, on this computer. */
const withGithub = test.extend({
  // Playwright reads the fixtures a test needs from this pattern.
  // eslint-disable-next-line no-empty-pattern
  githubApi: async ({}, use) => {
    const names = ["hello_1.2.3.deb", "hello_1.2.3.rpm"];
    let url = "";
    const github = await serve((req, res) => {
      if (req.url === "/repos/o/hello/releases/latest") {
        return void res.end(
          JSON.stringify({
            tag_name: "v1.2.3",
            body: "The first one",
            assets: names.map((name) => ({
              name,
              size: fixture(name.replace("_1.2.3", "")).length,
              url: `${url}/repos/o/hello/releases/assets/1`,
              browser_download_url: `${url}/files/${name}`,
            })),
          }),
        );
      }
      const name = req.url?.split("/").at(-1) ?? "";
      if (!names.includes(name)) return void res.writeHead(404).end();
      res.end(fixture(name.replace("_1.2.3", "")));
    });
    url = github.url;
    await use(url);
    github.close();
  },
});

withGithub("a GitHub repo gives its release", async ({ page, stack }) => {
  await allowHere(stack.url);
  await addLink(page, "github.com/o/hello");
  const build = await addedBuild(page, stack.url);
  expect(build).toMatchObject({
    version: "1.2.3",
    source: { kind: "github", repo: "o/hello", tag: "v1.2.3" },
  });
  await expect(page.getByText("The first one")).toBeVisible();
  await opensOnDebian(stack.url, build);
});
