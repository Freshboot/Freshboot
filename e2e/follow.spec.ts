import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { client } from "./lib/client.ts";
import { expect, test } from "./lib/stack.ts";

const fixture = (name: string) =>
  fs.readFileSync(
    path.join(
      import.meta.dirname,
      "../src/backend/tests/apps/fixtures/files",
      name,
    ),
  );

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

/** The events that came to the webhook. */
const received: string[] = [];

/** A GitHub with one release, and the webhook beside it. */
const withGithub = test.extend({
  // Playwright reads the fixtures a test needs from this pattern.
  // eslint-disable-next-line no-empty-pattern
  githubApi: async ({}, use) => {
    let url = "";
    const github = await serve((req, res) => {
      if (req.url === "/hook") {
        const parts: Buffer[] = [];
        req.on("data", (part: Buffer) => parts.push(part));
        return void req.on("end", () => {
          received.push(JSON.parse(Buffer.concat(parts).toString()).event);
          res.end();
        });
      }
      if (req.url?.startsWith("/repos/o/hello/releases?")) {
        const name = "hello_1.2.3.deb";
        return void res.end(
          JSON.stringify([
            {
              tag_name: "v1.2.3",
              published_at: "2026-01-01T00:00:00Z",
              assets: [
                {
                  name,
                  size: fixture("hello.deb").length,
                  url: `${url}/files/${name}`,
                  browser_download_url: `${url}/files/${name}`,
                  updated_at: "2026-01-01T00:00:00Z",
                },
              ],
            },
          ]),
        );
      }
      if (req.url === "/files/hello_1.2.3.deb") {
        return void res.end(fixture("hello.deb"));
      }
      res.writeHead(404).end("{}");
    });
    url = github.url;
    await use(url);
    github.close();
  },
});

withGithub(
  "following a repo builds, opens a test and tells",
  async ({ page, stack, githubApi }) => {
    const api = client(stack.url);
    await api.call("PATCH", "/settings", { "links.allow": ["127.0.0.1"] });
    // An app to follow with, from an upload.
    const data = fixture("hello.deb");
    const upload = await api.call<{ id: string }>("POST", "/app-uploads", {
      name: "hello.deb",
      size: data.length,
    });
    await fetch(`${stack.url}/api/v1/app-uploads/${upload.id}?offset=0`, {
      method: "PUT",
      headers: { "Content-Type": "application/octet-stream" },
      body: new Uint8Array(data),
    });
    const build = await api.call<{ app: { id: string } }>("POST", "/builds", {
      uploads: [upload.id],
    });

    await page.goto(`/apps/${build.app.id}`);
    await page.getByRole("button", { name: "Follow releases" }).click();
    await page.getByLabel("Address").fill(`${githubApi}/hook`);
    await page.getByRole("button", { name: "Save webhook" }).click();
    await expect(page.getByText(/^Sends to 127\.0\.0\.1/)).toBeVisible();

    await page.getByLabel("Repo link").fill("github.com/o/hello");
    await page.getByRole("switch", { name: "Open a test" }).click();
    await page.getByRole("checkbox", { name: "Debian 13" }).click();
    await page.getByRole("button", { name: "Follow", exact: true }).click();

    await expect(page.getByRole("link", { name: "o/hello" })).toBeVisible();
    await expect.poll(() => received).toEqual(["new_build", "test_ready"]);

    await page.getByRole("button", { name: /notice/ }).click();
    await page.getByText("Hello Tool 1.2.3: Hello Tool 1.2.3 is ready").click();
    await expect(page).toHaveURL(/\/tests\/[^/]+$/);

    await page.goto("/apps");
    await expect(page.getByTitle("Follows o/hello")).toBeVisible();
  },
);
