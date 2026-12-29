import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { describe, expect, onTestFinished, test } from "vitest";
import type { AppUpload, Build } from "../../../types/apps.ts";
import { testServer, type TestServer } from "../lib/server.ts";

const fixtures = path.join(import.meta.dirname, "fixtures/files");
const fixture = (name: string) => fs.readFileSync(path.join(fixtures, name));

async function putPiece(
  server: TestServer,
  id: string,
  offset: number,
  data: Buffer,
  headers: Record<string, string> = {},
) {
  const response = await fetch(
    `${server.url}/api/v1/app-uploads/${id}?offset=${offset}`,
    {
      method: "PUT",
      headers: { "Content-Type": "application/octet-stream", ...headers },
      body: new Uint8Array(data),
    },
  );
  return { status: response.status, body: await response.json() };
}

async function upload(
  server: TestServer,
  name: string,
  data: Buffer,
  headers: Record<string, string> = {},
): Promise<string> {
  const { body, status } = await server.ask("POST /app-uploads", {
    body: { name, size: data.length },
    headers,
  });
  expect(status).toBe(200);
  const piece = await putPiece(server, body.id, 0, data, headers);
  expect(piece.body).toMatchObject({ offset: data.length });
  return body.id;
}

/** A build of uploaded files. */
async function addFiles(
  server: TestServer,
  files: Record<string, Buffer>,
  more: object = {},
): Promise<Build> {
  const uploads = [];
  for (const [name, data] of Object.entries(files)) {
    uploads.push(await upload(server, name, data));
  }
  const { status, body } = await server.ask("POST /builds", {
    body: { uploads, ...more },
  });
  expect(body.error ?? null).toBeNull();
  expect(status).toBe(200);
  return body;
}

/** A web server on this computer that answers as the test says. */
async function site(handle: http.RequestListener) {
  const server = http.createServer(handle);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  onTestFinished(() => {
    server.closeAllConnections();
    server.close();
  });
  const { port } = server.address() as AddressInfo;
  return `http://127.0.0.1:${port}`;
}

const allow = (server: TestServer, ...addresses: string[]) =>
  server.ask("PATCH /settings", { body: { "links.allow": addresses } });

async function addLink(server: TestServer, link: string, more: object = {}) {
  const answer = await server.ask("POST /builds", {
    body: { link, ...more },
  });
  if (answer.status !== 200) return answer;
  await server.services.builds.fetching.settled(answer.body.id);
  return server.ask(`GET /builds/${answer.body.id}`);
}

const pickedName = (build: Build, system: string) => {
  const pick = build.picks.find((one) => one.system === system);
  return build.files.find((file) => file.id === pick?.file)?.name ?? null;
};

describe("uploads", () => {
  test("make a build with a file for each system", async () => {
    const server = await testServer();
    const build = await addFiles(server, {
      "hello.deb": fixture("hello.deb"),
      "hello.rpm": fixture("hello.rpm"),
      "hello-setup.exe": fixture("hello-setup.exe"),
      "hello.apk": fixture("hello.apk"),
    });
    expect(build).toMatchObject({
      number: 1,
      version: "1.2.3",
      state: "ready",
      app: { name: "Hello Tool" },
      source: { kind: "upload" },
    });
    expect(pickedName(build, "debian-13")).toBe("hello.deb");
    expect(pickedName(build, "fedora-45")).toBe("hello.rpm");
    expect(pickedName(build, "windows-11")).toBe("hello-setup.exe");
    expect(pickedName(build, "android-16-phone")).toBe("hello.apk");

    const app = await server.ask(`GET /apps/${build.app.id}`);
    expect(app.body).toMatchObject({ builds: 1, icon: true });
    expect(app.body.covers).toContain("ubuntu-26.04");
    const icon = await fetch(`${server.url}/api/v1/apps/${app.body.id}/icon`);
    expect(icon.headers.get("content-type")).toMatch(/^image\//);
    const list = await server.ask("GET /apps?q=hello");
    expect(list.body.items).toHaveLength(1);
  });

  test("go on where they were cut", async () => {
    const server = await testServer();
    const data = Buffer.alloc(3 * 1024 * 1024, 7);
    const { body } = await server.ask("POST /app-uploads", {
      body: { name: "tool.tar.gz", size: data.length },
    });
    const started = body as AppUpload;
    const request = http.request(
      `${server.url}/api/v1/app-uploads/${started.id}?offset=0`,
      {
        method: "PUT",
        headers: {
          "Content-Type": "application/octet-stream",
          "Content-Length": String(data.length),
        },
      },
    );
    request.on("error", () => {});
    request.write(data.subarray(0, 1024 * 1024));
    const offset = async () =>
      (await server.ask(`GET /app-uploads/${started.id}`)).body.offset;
    await expect.poll(offset).toBe(1024 * 1024);
    request.destroy();

    // The server may need a moment to see that the connection is gone.
    await expect
      .poll(async () => {
        const piece = await putPiece(
          server,
          started.id,
          1024 * 1024,
          data.subarray(1024 * 1024),
        );
        return (piece.body as { offset?: number }).offset;
      })
      .toBe(data.length);
    const stale = await putPiece(server, started.id, 0, data.subarray(0, 10));
    expect(stale.status).toBe(409);
  });

  test("are refused when too large or storage is full", async () => {
    const server = await testServer();
    await server.ask("PATCH /settings", { body: { "apps.maxFileMb": 1 } });
    const large = await server.ask("POST /app-uploads", {
      body: { name: "a.exe", size: 2 * 1024 * 1024 },
    });
    expect(large.status).toBe(413);
    await server.ask("PATCH /settings", {
      body: { "apps.maxFileMb": 102_400, "apps.maxStorageGb": 1 },
    });
    const full = await server.ask("POST /app-uploads", {
      body: { name: "a.exe", size: 2 * 1024 ** 3 },
    });
    expect(full.body.error.message).toMatch(/storage for apps is full/);
  });

  test("keep the same file once and drop it with its builds", async () => {
    const server = await testServer();
    const files = { "hello.deb": fixture("hello.deb") };
    const first = await addFiles(server, files);
    const second = await addFiles(server, files);
    expect(second.app.id).toBe(first.app.id);
    expect(second.number).toBe(2);
    const use = async () =>
      (await server.ask("GET /storage")).body.usedBytes as number;
    expect(await use()).toBe(files["hello.deb"].length);
    const blobs = path.join(server.dataDir, "apps/blobs");
    expect(fs.readdirSync(blobs)).toHaveLength(1);

    await server.ask(`DELETE /builds/${first.id}`);
    expect(fs.readdirSync(blobs)).toHaveLength(1);
    await server.ask(`DELETE /apps/${first.app.id}`);
    expect(fs.readdirSync(blobs)).toHaveLength(0);
    expect(await use()).toBe(0);
  });

  test("keep the last builds an app asks for", async () => {
    const server = await testServer();
    const first = await addFiles(server, {
      "a_1.0_amd64.deb": Buffer.from("1"),
    });
    await server.ask(`PATCH /apps/${first.app.id}`, {
      body: { keepBuilds: 2 },
    });
    for (const version of ["1.1", "1.2"]) {
      await addFiles(server, {
        [`a_${version}_amd64.deb`]: Buffer.from(version),
      });
    }
    const { body } = await server.ask(`GET /apps/${first.app.id}/builds`);
    expect(body.items.map((b: Build) => b.number)).toEqual([3, 2]);
  });

  test("remember a picked file for later builds", async () => {
    const server = await testServer();
    // The same packages with a few bytes more, so each build has its own.
    const build = (version: string) =>
      addFiles(server, {
        [`a_${version}_amd64.deb`]: Buffer.concat([
          fixture("hello.deb"),
          Buffer.from(version),
        ]),
        [`a-${version}-x86_64.AppImage`]: Buffer.concat([
          fixture("hello.AppImage"),
          Buffer.from(version),
        ]),
      });
    const first = await build("1.0");
    expect(pickedName(first, "debian-13")).toBe("a_1.0_amd64.deb");
    const image = first.files.find((f) => f.name.endsWith("AppImage"));
    const picked = await server.ask(`PUT /builds/${first.id}/picks/debian-13`, {
      body: { file: image?.id },
    });
    expect(pickedName(picked.body, "debian-13")).toBe("a-1.0-x86_64.AppImage");
    const second = await build("1.1");
    expect(pickedName(second, "debian-13")).toBe("a-1.1-x86_64.AppImage");
    expect(pickedName(second, "ubuntu-26.04")).toBe("a_1.1_amd64.deb");
  });
});

describe("who may", () => {
  test("see and change apps", async () => {
    const server = await testServer({ dev: false });
    const [owner, other, viewer] = [
      await server.account("member", "owner"),
      await server.account("member", "other"),
      await server.account("viewer"),
    ];
    const id = await upload(
      server,
      "hello.deb",
      fixture("hello.deb"),
      owner.key.headers,
    );
    const stolen = await server.ask("POST /builds", {
      body: { uploads: [id] },
      headers: other.key.headers,
    });
    expect(stolen.status).toBe(404);
    const { body: build } = await server.ask("POST /builds", {
      body: { uploads: [id], private: true },
      headers: owner.key.headers,
    });
    const as = (who: typeof owner, route: string, body?: unknown) =>
      server.ask(route, { body, headers: who.key.headers });
    const app = `/apps/${build.app.id}`;
    expect((await as(owner, `GET ${app}`)).status).toBe(200);
    expect((await as(other, `GET ${app}`)).status).toBe(404);
    expect((await as(viewer, `GET /builds/${build.id}`)).status).toBe(404);
    expect((await as(other, "GET /apps")).body.items).toEqual([]);

    await as(owner, `PATCH ${app}`, { private: false });
    expect((await as(other, `GET ${app}`)).status).toBe(200);
    expect((await as(other, `DELETE ${app}`)).status).toBe(403);
    expect(
      (await as(viewer, "POST /builds", { link: "a.example" })).status,
    ).toBe(403);
    const added = await as(other, "POST /builds", {
      link: "https://a.example",
      as: "web",
      app: build.app.id,
    });
    expect(added.status).toBe(403);
  });
});

describe("links", () => {
  test("to a private address are refused until an admin allows it", async () => {
    const server = await testServer();
    const at = await site((_req, res) => res.end("x"));
    const refused = await addLink(server, `${at}/tool.exe`);
    expect(refused.status).toBe(403);
    expect(refused.body.error.message).toMatch(/not fetched/);
    await allow(server, "127.0.0.1");
    expect((await addLink(server, `${at}/tool.exe`)).status).toBe(200);
  });

  test("that redirect to a private address are refused", async () => {
    const server = await testServer();
    await allow(server, "127.0.0.1");
    for (const target of ["http://10.1.2.3/a.exe", "http://[::1]/a.exe"]) {
      const at = await site((_req, res) =>
        res.writeHead(302, { Location: target }).end(),
      );
      const answer = await addLink(server, `${at}/tool.exe`);
      expect(answer.body.error.message).toMatch(/not fetched/);
    }
    expect((await server.ask("GET /apps")).body.items).toEqual([]);
  });

  test("download a file with the name the server gives", async () => {
    const server = await testServer();
    await allow(server, "127.0.0.1");
    const data = fixture("hello.deb");
    const at = await site((req, res) => {
      if (req.url === "/latest") {
        return void res.writeHead(302, { Location: "/get" }).end();
      }
      res.writeHead(200, {
        "Content-Type": "application/octet-stream",
        "Content-Disposition": 'attachment; filename="hello_1.2.3.deb"',
      });
      res.end(data);
    });
    const { body } = await addLink(server, `${at}/latest`);
    expect(body).toMatchObject({
      state: "ready",
      version: "1.2.3",
      app: { name: "Hello Tool" },
      source: { kind: "link", url: `${at}/latest` },
    });
    expect(body.files).toMatchObject([
      { name: "hello_1.2.3.deb", size: data.length, state: "ready" },
    ]);
    expect(pickedName(body, "debian-13")).toBe("hello_1.2.3.deb");
  });

  test("say when a download breaks", async () => {
    const server = await testServer();
    await allow(server, "127.0.0.1");
    const at = await site((_req, res) => {
      res.writeHead(200, { "Content-Length": "1000" });
      res.write("only this", () => res.socket?.destroy());
    });
    const { body } = await addLink(server, `${at}/tool.exe`);
    expect(body).toMatchObject({ state: "failed" });
    expect(body.files[0].error.message).toMatch(/stopped before/);
    const parts = path.join(server.dataDir, "apps/parts");
    expect(fs.readdirSync(parts)).toEqual([]);
  });

  test("that show a page make a web build", async () => {
    const server = await testServer();
    await allow(server, "127.0.0.1");
    const at = await site((req, res) => {
      if (req.url === "/gone") return void res.writeHead(404).end();
      res.writeHead(200, { "Content-Type": "text/html" });
      res.end("<!doctype html><title>An app</title>");
    });
    // The name ends like a program, the answer says it is a page.
    const { body } = await addLink(server, `${at}/download.exe`);
    expect(body).toMatchObject({
      state: "ready",
      url: `${at}/download.exe`,
      files: [],
      source: { kind: "web" },
    });
    expect((await addLink(server, `${at}/gone`)).body.error.message).toMatch(
      /404/,
    );
  });

  test("can be opened in the browser without being fetched", async () => {
    const server = await testServer();
    const { body } = await addLink(server, "freshboot.invalid/try", {
      as: "web",
    });
    expect(body).toMatchObject({ url: "https://freshboot.invalid/try" });
  });
});

describe("GitHub releases", () => {
  async function github() {
    const seen: { url: string; token: string | undefined }[] = [];
    const at = await site((req, res) => {
      const url = req.url ?? "";
      seen.push({ url, token: req.headers.authorization });
      const asset = (name: string, id: number) => ({
        name,
        size: fixture(name.replace(/_1\.2\.3/, "")).length,
        url: `${at}/repos/o/hello/releases/assets/${id}`,
        browser_download_url: `${at}/o/hello/releases/download/v1.2.3/${name}`,
      });
      const names = ["hello_1.2.3.deb", "hello_1.2.3.rpm", "hello_1.2.3.apk"];
      if (url === "/repos/o/hello/releases/latest") {
        return void res.end(
          JSON.stringify({
            tag_name: "v1.2.3",
            body: "## Changes\n- hello",
            assets: [
              ...names.map(asset),
              { ...asset("hello_1.2.3.deb", 9), name: "SHA256SUMS" },
            ],
          }),
        );
      }
      const id = /assets\/(\d+)$/.exec(url)?.[1];
      const name = id ? names[Number(id)] : url.split("/").at(-1);
      if (!name || !names.includes(name)) return void res.writeHead(404).end();
      res.end(fixture(name.replace(/_1\.2\.3/, "")));
    });
    const server = await testServer({ githubApi: at });
    await allow(server, "127.0.0.1");
    return { server, seen };
  }

  test("download what the systems need", async () => {
    const { server, seen } = await github();
    const { body } = await addLink(server, "github.com/o/hello");
    expect(body).toMatchObject({
      state: "ready",
      version: "1.2.3",
      notes: "## Changes\n- hello",
      source: { kind: "github", repo: "o/hello", tag: "v1.2.3" },
    });
    expect(body.files.map((f: { name: string }) => f.name)).not.toContain(
      "SHA256SUMS",
    );
    expect(pickedName(body, "debian-13")).toBe("hello_1.2.3.deb");
    expect(pickedName(body, "android-16-phone")).toBe("hello_1.2.3.apk");
    expect(seen.every(({ token }) => token === undefined)).toBe(true);
  });

  test("use the saved token through the API", async () => {
    const { server, seen } = await github();
    const token = `ghp_${"a".repeat(36)}`;
    await server.ask("PUT /me/github-token", { body: { token } });
    expect((await server.ask("GET /me/github-token")).body).toEqual({
      set: true,
    });
    const { body } = await addLink(server, "https://github.com/o/hello");
    expect(body.state).toBe("ready");
    expect(seen.map(({ url }) => url)).toContain(
      "/repos/o/hello/releases/assets/0",
    );
    expect(seen.every((one) => one.token === `Bearer ${token}`)).toBe(true);
    // Nowhere in clear text.
    const db = fs.readFileSync(path.join(server.dataDir, "db/freshboot.db"));
    expect(db.includes(token)).toBe(false);
  });
});
