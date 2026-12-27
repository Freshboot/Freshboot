import { createHash } from "node:crypto";
import { once } from "node:events";
import { expect, it } from "vitest";
import { WebSocket } from "ws";
import { Problem } from "../../http/errors.ts";
import { writeFrame } from "../../../types/screen-protocol.ts";
import { debian, person, playHost } from "../lib/machines.ts";
import { refusal, testServer } from "../lib/server.ts";

const windows = {
  ...debian,
  id: "windows-11",
  name: "Windows 11",
  family: "windows" as const,
  state: "not_built" as const,
  licenses: ["windows"],
};
const onWindows = "/hosts/builtin/systems/windows-11";

/** Two admins and a member, and a host that can't start its first build. */
async function start() {
  const server = await testServer({ dev: false });
  let builds = 0;
  const host = playHost({
    systems: [debian, windows],
    answers: {
      "systems.build": () =>
        builds++ ? {} : new Problem("conflict", "Not now"),
      "systems.files": () => ({ files: [{ name: "win.iso", size: 5 }] }),
    },
  });
  await host.connect(server);
  const as = async (role: "admin" | "member", name: string) => {
    const account = await server.account(role, name);
    return { account, ...person(server, account.headers) };
  };
  return {
    server,
    host,
    ada: await as("admin", "ada"),
    root: await as("admin", "root"),
    bob: await as("member", "bob"),
  };
}

it("asks for a license once and keeps who accepted it", async () => {
  const { host, ada, root } = await start();
  const accept = { accepted: ["windows"] };
  // A build that never started accepts nothing.
  const refused = await ada.ask(`POST ${onWindows}/build`, accept);
  expect(refused.status).toBe(409);
  expect(await ada.must("GET /licenses")).toEqual({ licenses: [] });

  await ada.must(`POST ${onWindows}/build`, accept);
  const { licenses } = await ada.must("GET /licenses");
  expect(licenses).toMatchObject([{ license: "windows", by: "ada" }]);

  // Somebody else builds later and accepts nothing again.
  await root.must(`POST ${onWindows}/build`, accept);
  expect(host.sent("systems.build").at(-1)?.params).toMatchObject({
    accepted: licenses,
  });
  expect(await root.must("GET /licenses")).toEqual({ licenses });
});

it("lists the images a host has", async () => {
  const { ada, bob } = await start();
  expect(await ada.must("GET /hosts/builtin/iso-files")).toEqual({
    files: [{ name: "win.iso", size: 5 }],
  });
  expect((await bob.ask("GET /hosts/builtin/iso-files")).status).toBe(403);
});

it("builds Windows from an ISO that was sent in pieces", async () => {
  const { server, host, ada, bob } = await start();
  const image = Buffer.from("not really an image");
  const file = { name: "Win11.iso", size: image.length };
  expect((await bob.ask("POST /iso-uploads", file)).status).toBe(403);
  const other = { name: "setup.exe", size: 5 };
  expect((await ada.ask("POST /iso-uploads", other)).status).toBe(400);

  const started = await ada.must("POST /iso-uploads", file);
  const piece = await fetch(
    `${server.url}/api/v1/app-uploads/${started.id}?offset=0`,
    {
      method: "PUT",
      headers: {
        ...ada.account.headers,
        Origin: server.url,
        "Content-Type": "application/octet-stream",
      },
      body: new Uint8Array(image),
    },
  );
  expect(piece.status).toBe(200);
  // An image is not part of the apps.
  expect((await ada.must("GET /storage")).usedBytes).toBe(0);
  const asBuild = { uploads: [started.id] };
  expect((await ada.ask("POST /builds", asBuild)).status).toBe(404);

  const sent = await ada.must(`POST /iso-uploads/${started.id}`);
  const key = "AAAAA-BBBBB-CCCCC-DDDDD-EEEEE";
  const body = {
    accepted: ["windows"],
    source: { kind: "file", upload: sent.id, key },
  };
  const debianBuild = "POST /hosts/builtin/systems/debian-13/build";
  expect((await ada.ask(debianBuild, body)).status).toBe(400);
  // The first try is refused by the host.
  await ada.ask(`POST ${onWindows}/build`, body);
  await ada.must(`POST ${onWindows}/build`, body);
  expect(host.sent("systems.build").at(-1)?.params).toMatchObject({
    source: {
      kind: "file",
      key,
      file: {
        ...file,
        sha256: createHash("sha256").update(image).digest("hex"),
      },
    },
  });
  const audit = await ada.must("GET /audit");
  expect(JSON.stringify(audit)).not.toContain(key);
});

it("shows the screen of a build to admins, only to watch", async () => {
  const { server, host, ada, bob } = await start();
  const path = `${server.ws}/ws/v1/hosts/builtin/systems/windows-11/screen`;
  const headers = { ...ada.account.headers, Origin: server.url };
  // Nothing runs, so there is nothing to see.
  expect(await refusal(path, headers)).toBe(404);

  host.event("systems.changed", {
    system: {
      ...windows,
      state: "building",
      build: {
        step: "install",
        number: 2,
        steps: 4,
        message: "Installing",
        startedAt: new Date().toISOString(),
        screen: true,
      },
    },
  });
  await expect
    .poll(async () => (await ada.must("GET /systems/windows-11")).hosts[0])
    .toHaveProperty("build");
  expect(
    await refusal(path, { ...bob.account.headers, Origin: server.url }),
  ).toBe(403);

  const viewer = new WebSocket(path, { headers });
  const got: Buffer[] = [];
  viewer.on("message", (data: Buffer, binary) => binary && got.push(data));
  await once(viewer, "open");
  await expect.poll(() => host.screens.length).toBe(1);
  const side = host.screens[0]!;
  if (side.socket.readyState !== side.socket.OPEN) {
    await once(side.socket, "open");
  }
  expect(host.sent("stream.open")[0]?.params).toMatchObject({
    target: { kind: "build", system: "windows-11" },
  });
  const picture = Buffer.from([1, 2, 3]);
  side.socket.send(picture);
  await expect.poll(() => got).toEqual([picture]);

  viewer.send(writeFrame({ type: "wantControl", take: true }));
  viewer.send(writeFrame({ type: "text", text: "bad" }));
  const seen = writeFrame({
    type: "viewer",
    control: { type: "seen", sequence: 1 },
  });
  viewer.send(seen);
  await expect.poll(() => side.got).toEqual([Buffer.from(seen)]);
  viewer.close();
});

it("tells the admins when a build is done", async () => {
  const { host, ada, bob } = await start();
  const news = async (who: typeof ada) =>
    (await who.must("GET /notices")).items;
  const changed = (more: object) =>
    host.event("systems.changed", { system: { ...windows, ...more } });
  const build = {
    step: "save",
    number: 4,
    steps: 4,
    message: "Saving",
    startedAt: new Date().toISOString(),
  };
  const builtAt = new Date().toISOString();

  changed({ state: "building", build });
  changed({ state: "ready", builtAt });
  await expect
    .poll(() => news(ada))
    .toMatchObject([
      {
        kind: "system_built",
        data: { system: "Windows 11" },
        path: "/systems/windows-11",
      },
    ]);
  expect(await news(bob)).toEqual([]);
  const [notice] = await news(ada);
  await ada.must(`DELETE /notices/${notice.id}`);

  // A cancelled rebuild leaves the old system and says nothing.
  changed({ state: "ready", builtAt, build });
  changed({ state: "ready", builtAt });
  await expect
    .poll(async () => (await ada.must("GET /systems/windows-11")).hosts[0])
    .not.toHaveProperty("build");
  expect(await news(ada)).toEqual([]);
});
