import { once } from "node:events";
import fs from "node:fs";
import { eq } from "drizzle-orm";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { writeFrame } from "../../../types/screen-protocol.ts";
import type { Share, Shared } from "../../../types/share.ts";
import { hashToken } from "../../crypto/tokens.ts";
import { shares } from "../../share/tables.ts";
import { openScreen, person, playHost } from "../lib/machines.ts";
import { refusal, testServer } from "../lib/server.ts";
import { openLink, tokenOf } from "../lib/shares.ts";

const typed = (text: string) => ({ type: "text", text }) as const;
const bytes = (text: string) => Buffer.from(writeFrame(typed(text)));
const take = { type: "wantControl", take: true } as const;
const over = {
  status: 422,
  body: { error: { code: "link_not_valid", message: "This link has ended" } },
};

/** Ada has a test with two machines, Bob is a member, Vera a viewer. */
async function start({ trustProxy = [] as string[], open = {} } = {}) {
  const server = await testServer({ dev: false, trustProxy });
  const host = playHost();
  await host.connect(server);
  const accounts = {
    ada: await server.account("member", "ada"),
    bob: await server.account("member", "bob"),
    vera: await server.account("viewer", "vera"),
    root: await server.account("admin", "root"),
  };
  const ada = person(server, accounts.ada.headers);
  const root = person(server, accounts.root.headers);
  const test = await ada.open(2, open);
  const [first = "", second = ""] = test.machines.map(({ id }) => id);
  for (const id of [first, second]) {
    await expect.poll(() => ada.state(id)).toBe("ready");
  }
  const share = (terms: object, by = ada) =>
    by.must("POST /shares", {
      kind: "live",
      test: test.id,
      ...terms,
    }) as Promise<{ share: Share; link: string }>;
  const tryLink = (link: string, more: object = {}, headers = {}) =>
    server.ask("POST /share-sessions", {
      headers,
      body: { token: tokenOf(link), ...more },
    });
  const settings = (changes: object) => root.must("PATCH /settings", changes);
  /** Opens a screen and gives both ends of it. */
  const watch = async (
    who: { headers: Record<string, string>; share?: string },
    id = first,
  ) => {
    const before = host.screens.length;
    const screen = await openScreen(server, id, who.headers, who.share);
    await expect.poll(() => host.screens.length).toBe(before + 1);
    const side = host.screens.at(-1);
    if (!side) throw new Error("no stream");
    if (side.socket.readyState !== side.socket.OPEN) {
      await once(side.socket, "open");
    }
    const people = () => {
      const said = screen.said.findLast(({ type }) => type === "people");
      return said?.type === "people" ? said.people : [];
    };
    return { ...screen, host: side, people };
  };
  return {
    ...{ server, host, accounts, ada, root, test, first, second },
    ...{ share, tryLink, settings, watch },
  };
}

type Setup = Awaited<ReturnType<typeof start>>;

/** A build of a real package, that Ada or somebody else may open. */
async function addBuild({ server, ada }: Setup): Promise<string> {
  const data = fs.readFileSync(
    new URL("../apps/fixtures/files/hello.deb", import.meta.url),
  );
  const { id } = await ada.must("POST /app-uploads", {
    name: "hello.deb",
    size: data.length,
  });
  await fetch(`${server.url}/api/v1/app-uploads/${id}?offset=0`, {
    method: "PUT",
    headers: { "Content-Type": "application/octet-stream", ...ada.headers },
    body: new Uint8Array(data),
  });
  const build = await ada.must("POST /builds", {
    uploads: [id],
  });
  return build.id;
}

describe("making links", () => {
  it("gives a long random token once and keeps only its hash", async () => {
    const { server, ada, share } = await start();
    const { link, share: made } = await share({});
    expect(link).toMatch(/^\/s#[\w-]{43,}$/);
    const row = server.services.db.select().from(shares).get();
    expect(row?.tokenHash).toBe(hashToken(tokenOf(link)));
    const list = await ada.must("GET /shares");
    expect(list.items).toMatchObject([
      { id: made.id, lastUsedAt: null, works: true, guests: 0 },
    ]);
    expect(JSON.stringify(list)).not.toContain(tokenOf(link));
    expect(JSON.stringify(list)).not.toContain(row?.tokenHash);
  });

  it("ends a live link after a day and others after a week", async () => {
    const { share, test, settings } = await start();
    const hours = async (terms: object) => {
      const { createdAt, expiresAt } = (await share(terms)).share;
      return (Date.parse(expiresAt) - Date.parse(createdAt)) / 3_600_000;
    };
    const result = { kind: "result", test: test.id, shows: [] };
    expect(await hours({})).toBe(24);
    expect(await hours(result)).toBe(168);
    expect(await hours({ hours: 3 })).toBe(3);
    await settings({ "sharing.maxDays": 2 });
    expect(await hours(result)).toBe(48);
    await expect(share({ hours: 49 })).rejects.toThrow("2 days at most");
  });

  it("never gives more than the person has who makes it", async () => {
    const { server, accounts, ada, test, share } = await start();
    const bob = person(server, accounts.bob.headers);
    const vera = person(server, accounts.vera.headers);
    // Bob may look at the test of Ada, not use it.
    await share({}, bob);
    await expect(share({ control: true }, bob)).rejects.toThrow("only watch");
    await expect(share({}, vera)).rejects.toThrow("not allowed");
    await ada.must(`PATCH /tests/${test.id}`, { private: true });
    await expect(share({}, bob)).rejects.toThrow("not_found");
    await expect(share({ machine: "m_other" })).rejects.toThrow("not_found");
  });

  it("shows and ends only your own links, an admin all", async () => {
    const { server, accounts, ada, root, share } = await start();
    const bob = person(server, accounts.bob.headers);
    const { share: made, link } = await share({});
    expect((await bob.must("GET /shares?all=true")).items).toEqual([]);
    expect((await bob.ask(`DELETE /shares/${made.id}`)).status).toBe(404);
    expect((await root.must("GET /shares")).items).toEqual([]);
    expect((await root.must("GET /shares?all=true")).items).toHaveLength(1);
    const guest = await openLink(server, link);
    await root.must(`DELETE /shares/${made.id}`);
    expect((await guest.of("GET ")).status).toBe(401);
    expect((await ada.must("GET /shares")).items).toEqual([]);
  });

  it("writes down who made, used and ended a link", async () => {
    const { server, ada, root, share } = await start();
    const { share: made, link } = await share({ password: "open sesame" });
    await openLink(server, link, { password: "open sesame" });
    await openLink(server, link, { password: "open sesame" });
    await ada.must(`DELETE /shares/${made.id}`);
    const { items } = await root.must("GET /audit?limit=100");
    const text = JSON.stringify(items);
    expect(
      items
        .map(({ action }: { action: string }) => action)
        .filter((action: string) => action.startsWith("share.")),
    ).toEqual(["share.revoked", "share.used", "share.created"]);
    expect(text).not.toContain(tokenOf(link));
    expect(text).not.toContain("open sesame");
  });
});

describe("the person who made a link", () => {
  it.each([
    ["is removed", "DELETE", "", undefined],
    ["is removed and the tests go to somebody", "DELETE", "give", undefined],
    ["is disabled", "PATCH", "", { disabled: true }],
    ["may only look now", "PATCH", "", { role: "viewer" }],
  ])("%s", async (_, method, things, change) => {
    const { server, accounts, root, share, tryLink, watch } = await start();
    const { link } = await share({ control: true });
    const guest = await openLink(server, link);
    const screen = await watch(guest);
    const heir = things ? `?things=give&to=${accounts.bob.user.id}` : "";
    await root.must(`${method} /users/${accounts.ada.user.id}${heir}`, change);
    await expect.poll(screen.closeCode, { timeout: 1500 }).toBeDefined();
    expect((await guest.of("GET ")).status).toBe(401);
    expect(await tryLink(link)).toMatchObject(over);
  });

  it("may no longer see the test", async () => {
    const { server, accounts, ada, test, share, tryLink } = await start();
    const { link } = await share({}, person(server, accounts.bob.headers));
    const guest = await openLink(server, link);
    await ada.must(`PATCH /tests/${test.id}`, { private: true });
    expect((await guest.of("GET ")).status).toBe(401);
    expect(await tryLink(link)).toMatchObject(over);
  });

  it("may no longer share with people outside", async () => {
    const { server, ada, accounts, settings, share, tryLink } = await start();
    const { link } = await share({});
    const guest = await openLink(server, link);
    expect(await ada.must("GET /share-rules")).toMatchObject({ guests: true });
    await settings({ "members.shareOutside": false });
    expect(await ada.must("GET /share-rules")).toMatchObject({ guests: false });
    expect((await guest.of("GET ")).status).toBe(401);
    expect(await tryLink(link)).toMatchObject({
      body: { error: { code: "sign_in_needed" } },
    });
    // People with an account can still open it.
    expect((await tryLink(link, {}, accounts.bob.headers)).status).toBe(200);
  });
});

describe("opening links", () => {
  it("shows a guest what is shared and nothing else", async () => {
    const { server, share, test, first, second, ada } = await start();
    const { link } = await share({ machine: first });
    const guest = await openLink(server, link);
    const shared: Shared = (await guest.of("GET ")).body;
    expect(shared).toMatchObject({
      kind: "live",
      by: "ada",
      control: false,
      you: { name: "Guest", guest: true },
    });
    expect(shared.test?.machines.map(({ id }) => id)).toEqual([first]);
    expect(shared.test?.machines[0]).not.toHaveProperty("host");
    expect(
      await refusal(screenUrl(server.ws, guest.share, second), guest.headers),
    ).toBe(404);

    // The cookie opens no other route and no other link.
    for (const route of [
      "GET /settings",
      `GET /tests/${test.id}`,
      `GET /machines/${first}`,
      `POST /machines/${first}/close`,
      "GET /events",
      "GET /shares",
    ]) {
      expect((await guest.ask(route)).status, route).toBe(401);
    }
    const other = await share({});
    expect((await guest.ask(`GET /shared/${other.share.id}`)).status).toBe(401);
    const forged = guest.headers.Cookie?.replace(guest.share, other.share.id);
    expect(
      await server.ask(`GET /shared/${other.share.id}`, {
        headers: { Cookie: forged ?? "" },
      }),
    ).toMatchObject({ status: 401 });
    expect((await ada.ask(`GET /shared/${guest.share}`)).status).toBe(401);
  });

  it("sets a cookie that scripts and other sites can't use", async () => {
    const { share, tryLink } = await start();
    const { link, share: made } = await share({});
    const answer = await tryLink(link);
    const cookie = answer.headers.get("set-cookie") ?? "";
    expect(cookie).toContain(`freshboot_guest_${made.id}=`);
    expect(cookie).toMatch(/HttpOnly/);
    expect(cookie).toMatch(/SameSite=Strict/);
    expect(cookie).not.toContain(tokenOf(link));
    expect(answer.headers.get("referrer-policy")).toBe("no-referrer");
    expect(answer.headers.get("x-robots-tag")).toMatch(/noindex/);
  });

  it("says the same about every link that does not count", async () => {
    const { server, ada, share, tryLink } = await start();
    const { db } = server.services;
    const expired = await share({ password: "open sesame" });
    db.update(shares)
      .set({ expiresAt: new Date(Date.now() - 1).toISOString() })
      .where(eq(shares.id, expired.share.id))
      .run();
    const revoked = await share({});
    await ada.must(`DELETE /shares/${revoked.share.id}`);
    for (const link of [expired.link, revoked.link, "/s#nothing", "/s#"]) {
      expect(await tryLink(link)).toMatchObject(over);
    }
    expect((await ada.must("GET /shares")).items).toEqual([]);
  });

  it("asks for the password and slows down guessing", async () => {
    const { server, share, tryLink } = await start({
      trustProxy: ["127.0.0.1"],
    });
    const { link } = await share({ password: "open sesame" });
    const from = (address: string) => ({ "X-Forwarded-For": address });
    const code = async (password: string | undefined, address: string) => {
      const answer = await tryLink(
        link,
        password === undefined ? {} : { password },
        from(address),
      );
      return answer.status === 200 ? "ok" : answer.body.error.code;
    };
    expect(await code(undefined, "203.0.113.1")).toBe("password_needed");
    for (let i = 0; i < 5; i += 1) {
      expect(await code(`guess ${i}`, "203.0.113.1")).toBe("wrong_password");
    }
    expect(await code("open sesame", "203.0.113.1")).toBe("too_many_requests");
    // Somebody else does not have to wait for that.
    expect(await code("open sesame", "198.51.100.1")).toBe("ok");
    await expect(openLink(server, link)).rejects.toThrow("password_needed");
  });

  it("needs an account when an admin wants that", async () => {
    const { server, accounts, share, tryLink, settings, watch } = await start();
    const { link } = await share({});
    const guest = await openLink(server, link);
    const screen = await watch(guest);
    const vera = await openLink(server, link, {
      headers: accounts.vera.headers,
    });
    await settings({ "sharing.guests": false });
    await expect.poll(screen.closeCode).toBe(1008);
    expect((await guest.of("GET ")).status).toBe(401);
    expect(await tryLink(link)).toMatchObject({
      body: { error: { code: "sign_in_needed" } },
    });
    expect((await vera.of("GET ")).body.you).toEqual({
      name: "vera",
      guest: false,
    });
    server.services.sessions.end(
      accounts.vera.user.id,
      accounts.vera.sessionId,
    );
    expect((await vera.of("GET ")).status).toBe(401);
  });

  it("takes a name others can read, and no tricks in it", async () => {
    const { server, accounts, share } = await start();
    const { link } = await share({});
    const guest = await openLink(server, link);
    const name = (value: string, who = guest) =>
      who.of("PATCH /me", { name: value });
    expect((await name(" Kim ")).status).toBe(200);
    expect((await guest.of("GET ")).body.you.name).toBe("Kim");
    for (const bad of ["", "  ", "a\u202eb", "a\nb", "x".repeat(41)]) {
      expect((await name(bad)).status).toBe(400);
    }
    const bob = await openLink(server, link, { headers: accounts.bob.headers });
    expect((await name("ada", bob)).status).toBe(409);
  });
});

const screenUrl = (ws: string, share: string, machine: string) =>
  `${ws}/ws/v1/shared/${share}/machines/${machine}/screen`;

describe("a live link", () => {
  it("lets a guest watch, and a changed page can't do more", async () => {
    const { server, share, watch, ada, first } = await start();
    const guest = await openLink(server, (await share({})).link);
    const screen = await watch(guest);
    expect(screen.said[0]).toEqual({
      type: "access",
      control: false,
      mayControl: false,
    });
    const picture = Buffer.from([1, 2, 3]);
    screen.host.socket.send(picture);
    await expect.poll(() => screen.frames).toEqual([picture]);

    const owner = await watch(ada);
    owner.send(take);
    await expect.poll(owner.access).toMatchObject({ control: true });
    const me = screen.people().find(({ you }) => you)?.id ?? 0;
    screen.send(take);
    screen.send({ type: "answer", person: me, give: true });
    screen.send(typed("bad"));
    screen.send({ type: "key", code: 30, down: true });
    screen.send({ type: "setClipboard", text: "bad" });
    screen.send({ type: "release" });
    screen.send({
      type: "viewer",
      control: { type: "seen", sequence: 1 },
    });
    await expect.poll(() => screen.host.got.length).toBeGreaterThan(0);
    expect(screen.host.got.map((frame) => frame[0])).toEqual([0x20]);
    expect(await ada.machine(first)).toMatchObject({
      control: { name: "ada" },
    });
  });

  it("lets a guest ask for control, get it and lose it", async () => {
    const { server, share, watch, ada } = await start();
    const guest = await openLink(server, (await share({ control: true })).link);
    await guest.of("PATCH /me", { name: "Kim" });
    const [owner, kim] = [await watch(ada), await watch(guest)];
    owner.send(take);
    await expect.poll(owner.access).toMatchObject({ control: true });
    expect(kim.access()).toMatchObject({ mustAsk: true, by: "ada" });

    const asking = () => owner.people().find(({ name }) => name === "Kim");
    kim.send(take);
    kim.send(typed("early"));
    await expect.poll(asking).toMatchObject({ asks: true, guest: true });
    const id = asking()?.id ?? 0;
    // Only the one who has it answers.
    kim.send({ type: "answer", person: id, give: true });
    owner.send({ type: "answer", person: id, give: false });
    await expect.poll(asking).toMatchObject({ asks: false });
    expect(kim.access()).toMatchObject({ control: false });

    kim.send(take);
    await expect.poll(asking).toMatchObject({ asks: true });
    owner.send({ type: "answer", person: id, give: true });
    await expect.poll(kim.access).toMatchObject({ control: true });
    await expect.poll(owner.access).toMatchObject({ by: "Kim" });
    kim.send(typed("mine"));
    await expect.poll(() => kim.host.got.at(-1)).toEqual(bytes("mine"));

    owner.send(take);
    await expect.poll(kim.access).toMatchObject({ control: false });
    const before = kim.host.got.length;
    kim.send(typed("late"));
    owner.send(typed("back"));
    await expect.poll(() => owner.host.got.at(-1)).toEqual(bytes("back"));
    expect(kim.host.got.slice(before)).not.toContainEqual(bytes("late"));

    // Whoever asked gets it when nobody has it any more.
    kim.send(take);
    await expect.poll(asking).toMatchObject({ asks: true });
    owner.send({ type: "wantControl", take: false });
    await expect.poll(kim.access).toMatchObject({ control: true });
    expect(kim.host.got).not.toContainEqual(bytes("early"));
  });

  it("never gives a guest the clipboard of somebody else", async () => {
    const { server, share, watch, ada } = await start();
    const { link } = await share({ control: true });
    const guest = await openLink(server, link);
    const [owner, kim] = [await watch(ada), await watch(guest)];
    owner.send(take);
    owner.send({ type: "setClipboard", text: "my password" });
    await expect.poll(() => owner.host.got.length).toBe(1);
    const copied = Buffer.concat([Buffer.from([0x05]), Buffer.from("secret")]);
    const picture = Buffer.from([1, 2]);
    for (const side of [owner, kim]) {
      side.host.socket.send(copied);
      side.host.socket.send(picture);
    }
    await expect.poll(() => owner.frames).toEqual([copied, picture]);
    await expect.poll(() => kim.frames).toEqual([picture]);

    owner.send({ type: "wantControl", take: false });
    kim.send(take);
    kim.send(typed("x"));
    await expect.poll(() => kim.host.got.length).toBe(2);
    expect(kim.host.got).toEqual([
      Buffer.from(writeFrame({ type: "setClipboard", text: "" })),
      bytes("x"),
    ]);
    // Now it is what the guest copies in the machine.
    kim.host.socket.send(copied);
    await expect.poll(() => kim.frames).toEqual([picture, copied]);
  });

  it("cuts open streams within a second when it is revoked", async () => {
    const { server, share, watch, ada } = await start();
    const { link, share: made } = await share({ control: true });
    const guest = await openLink(server, link);
    const [owner, kim] = [await watch(ada), await watch(guest)];
    kim.send(take);
    await expect.poll(kim.access).toMatchObject({ control: true });
    const events = await fetch(
      `${server.url}/api/v1/shared/${guest.share}/events`,
      { headers: guest.headers },
    );
    const ended = events.text();
    const closed = once(kim.socket, "close");
    const from = performance.now();
    await ada.must(`DELETE /shares/${made.id}`);
    kim.send(typed("too late"));
    await Promise.all([closed, ended]);
    expect(performance.now() - from).toBeLessThan(1000);
    expect(kim.closeCode()).toBe(1008);
    await expect.poll(() => kim.host.socket.readyState).toBe(3);
    expect(kim.host.got).not.toContainEqual(bytes("too late"));
    expect(owner.closeCode()).toBeUndefined();
    await expect.poll(owner.access).not.toHaveProperty("by");
  });

  it.each([
    [
      "is removed",
      ({ server, accounts }: Setup) =>
        person(server, accounts.root.headers).must(
          `DELETE /users/${accounts.bob.user.id}`,
        ),
    ],
    [
      "is disabled",
      ({ root, accounts }: Setup) =>
        root.must(`PATCH /users/${accounts.bob.user.id}`, { disabled: true }),
    ],
    [
      "may no longer see it",
      ({ ada, test }: Setup) =>
        ada.must(`PATCH /tests/${test.id}`, { private: true }),
    ],
    [
      "becomes a viewer",
      ({ root, accounts }: Setup) =>
        root.must(`PATCH /users/${accounts.bob.user.id}`, { role: "viewer" }),
    ],
  ])("ends when the person who made it %s", async (_, lose) => {
    const setup = await start();
    const { server, accounts, share, watch, tryLink } = setup;
    const bob = person(server, accounts.bob.headers);
    const { link } = await share({}, bob);
    const guest = await openLink(server, link);
    const screen = await watch(guest);
    await lose(setup);
    await expect.poll(screen.closeCode).toBe(1008);
    expect((await guest.of("GET ")).status).toBe(401);
    expect(await tryLink(link)).toMatchObject(over);
  });

  it("ends with the machine, or leads to the result", async () => {
    const { server, host, share, watch, ada, test, first, tryLink } =
      await start();
    host.keep(first, "screenshot", Buffer.from("a picture"));
    host.keep(first, "log", Buffer.from("a secret"));
    const files = () => server.services.artifacts.ofTest(test.id);
    await expect.poll(() => files().length).toBe(2);
    const idOf = (kind: string) =>
      files().find((file) => file.kind === kind)?.id ?? "";
    const plain = await share({ machine: first });
    const after = await share({ machine: first, after: ["screenshots"] });
    const [one, two] = [
      await openLink(server, plain.link),
      await openLink(server, after.link),
    ];
    // Nothing of the result shows while the machine runs.
    expect((await two.of("GET ")).body.files).toEqual([]);
    expect((await two.of(`GET /artifacts/${idOf("screenshot")}`)).status).toBe(
      404,
    );
    const screen = await watch(one);
    await ada.must(`POST /machines/${first}/close`);
    await expect.poll(() => ada.state(first)).toBe("closed");
    await expect.poll(screen.closeCode).not.toBeUndefined();
    expect((await one.of("GET ")).status).toBe(401);
    expect(await tryLink(plain.link)).toMatchObject(over);
    const shared = (await two.of("GET ")).body as Shared;
    expect(shared.files.map(({ kind }) => kind)).toEqual(["screenshot"]);
    expect((await two.of(`GET /artifacts/${idOf("log")}`)).status).toBe(404);
    expect((await fetchFile(server.url, two, idOf("screenshot"))).body).toBe(
      "a picture",
    );
  });
});

async function fetchFile(
  url: string,
  guest: { share: string; headers: Record<string, string> },
  id: string,
) {
  const response = await fetch(
    `${url}/api/v1/shared/${guest.share}/artifacts/${id}`,
    { headers: guest.headers },
  );
  return { status: response.status, body: await response.text() };
}

it("a result link shows the parts that were picked", async () => {
  const { server, host, share, test, first, second } = await start();
  host.keep(first, "screenshot", Buffer.from("a picture"));
  host.keep(first, "log", Buffer.from("a secret"));
  host.keep(second, "screenshot", Buffer.from("not this"));
  const files = () => server.services.artifacts.ofTest(test.id);
  await expect.poll(() => files().length).toBe(3);
  const picture = files().find(
    ({ kind, machine }) => kind === "screenshot" && machine === first,
  );
  if (!picture) throw new Error("no picture");
  const { link } = await share({
    kind: "result",
    machine: first,
    shows: ["screenshots"],
  });
  const guest = await openLink(server, link);
  expect((await guest.of("GET ")).body.files).toMatchObject([
    { id: picture.id },
  ]);
  expect((await fetchFile(server.url, guest, picture.id)).body).toBe(
    "a picture",
  );
  for (const { id } of files().filter((one) => one.id !== picture.id)) {
    expect((await fetchFile(server.url, guest, id)).status).toBe(404);
  }
  // A result is only to read, also while the machine still runs.
  const url = screenUrl(server.ws, guest.share, first);
  expect(await refusal(url, guest.headers)).toBe(404);
  expect((await guest.of("POST /machines", {})).status).toBe(422);
  expect((await guest.of("POST /close")).status).toBe(404);
});

it("shows the lines of a failure only with the log", async () => {
  const { server, host, share, first, ada } = await start();
  host.say(first, {
    state: "failed",
    step: "installing",
    code: "installer_failed",
    message: "The installer ended with exit code 1603",
    details: ["a secret line"],
    usable: true,
  });
  await expect.poll(() => ada.state(first)).toBe("failed");
  const seen = async (terms: object) => {
    const { link } = await share({ machine: first, ...terms });
    const guest = await openLink(server, link);
    return JSON.stringify((await guest.of("GET ")).body);
  };
  const without = await seen({ kind: "result", shows: ["screenshots"] });
  expect(without).toContain("exit code 1603");
  expect(without).not.toContain("a secret line");
  const live = await seen({ after: ["logs"] });
  expect(live).toContain("exit code 1603");
  expect(live).not.toContain("a secret line");
  const withLog = await seen({ kind: "result", shows: ["logs"] });
  expect(withLog).toContain("a secret line");
});

it("shows the edited copy of a screenshot, never the original", async () => {
  const { server, host, share, ada, test, first } = await start();
  // The smallest PNG there is.
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
    "base64",
  );
  host.keep(first, "screenshot", png);
  const files = () => server.services.artifacts.ofTest(test.id);
  await expect.poll(() => files()[0]?.state).toBe("complete");
  const original = files()[0]?.id ?? "";
  const copied = await fetch(
    `${server.url}/api/v1/artifacts/${original}/copies`,
    {
      method: "POST",
      headers: { "Content-Type": "image/png", ...ada.headers },
      body: new Uint8Array(png),
    },
  );
  expect(copied.status).toBe(200);
  const { link } = await share({ kind: "result", shows: ["screenshots"] });
  const guest = await openLink(server, link);
  const shown = ((await guest.of("GET ")).body as Shared).files;
  expect(shown).toHaveLength(1);
  expect(shown[0]?.id).not.toBe(original);
  expect((await fetchFile(server.url, guest, original)).status).toBe(404);
});

describe("a link that opens a build fresh", () => {
  const terms = (build: string, more: object = {}) => ({
    kind: "fresh",
    build,
    systems: ["debian-13"],
    test: undefined,
    ...more,
  });

  it("is for people with an account unless an admin allows more", async () => {
    const setup = await start();
    const { server, accounts, ada, share, tryLink, settings, watch } = setup;
    const build = await addBuild(setup);
    const { link } = await share(terms(build, { network: "off", minutes: 7 }));
    expect(await tryLink(link)).toMatchObject({
      body: { error: { code: "sign_in_needed" } },
    });
    await expect(share(terms(build, { anyone: true }))).rejects.toThrow(
      "forbidden",
    );
    // Even a viewer, who can't open machines on their own.
    const vera = await openLink(server, link, {
      headers: accounts.vera.headers,
    });
    expect((await vera.of("GET ")).body).toMatchObject({
      test: null,
      offer: {
        app: "Hello Tool",
        version: "1.2.3",
        network: "off",
        minutes: 7,
      },
    });
    const opened: Shared = (await vera.of("POST /machines", {})).body;
    const machine = opened.test?.machines[0];
    expect(machine).toMatchObject({
      system: { id: "debian-13" },
      app: { name: "Hello Tool", version: "1.2.3" },
      mayControl: true,
    });
    const id = machine?.id ?? "";
    const asOwner = await ada.must(`GET /tests/${opened.test?.id}`);
    expect(asOwner).toMatchObject({ private: true });
    const [request] = setup.host
      .sent("machine.open")
      .filter(({ params }) => (params as { machine: string }).machine === id);
    expect(request?.params).toMatchObject({ network: { mode: "off" } });
    await expect.poll(() => ada.state(id)).toBe("ready");
    const screen = await watch(vera, id);
    screen.send(take);
    await expect.poll(screen.access).toMatchObject({ control: true });

    // Others with the link don't see it.
    const bob = await openLink(server, link, { headers: accounts.bob.headers });
    expect((await bob.of("GET ")).body.test).toBeNull();
    expect(
      await refusal(screenUrl(server.ws, bob.share, id), bob.headers),
    ).toBe(404);

    await settings({ "sharing.freshForAnyone": true });
    const open = await share(terms(build, { anyone: true }));
    const guest = await openLink(server, open.link);
    expect((await guest.of("POST /machines", {})).status).toBe(200);
    await settings({ "sharing.freshForAnyone": false });
    expect((await guest.of("GET ")).status).toBe(401);
  });

  it("keeps to its limits", async () => {
    const setup = await start({ trustProxy: ["127.0.0.1"] });
    const { server, ada, share, settings } = setup;
    const build = await addBuild(setup);
    await settings({ "sharing.freshForAnyone": true });
    const { link, share: made } = await share(
      terms(build, { anyone: true, atOnce: 2, starts: 4, startsPerAddress: 2 }),
    );
    const browser = async (address: string) => {
      const guest = await openLink(server, link, {
        headers: { "X-Forwarded-For": address },
      });
      return {
        ...guest,
        start: async (body: object = {}) => {
          const answer = await guest.of("POST /machines", body);
          return answer.status === 200 ? "ok" : answer.body.error.code;
        },
        close: () => guest.of("POST /close"),
      };
    };
    const [a, b, c] = [
      await browser("203.0.113.1"),
      await browser("203.0.113.1"),
      await browser("198.51.100.7"),
    ];
    expect(await a.start({ systems: ["windows-11"] })).toBe("bad_request");
    expect(await a.start({ minutes: 9999 })).toBe("bad_request");
    // Two at the same time only get what one after the other would.
    const both = await Promise.all([a.start(), a.start()]);
    expect(both.sort()).toEqual(["conflict", "ok"]);
    expect(await b.start()).toBe("ok");
    expect(await c.start()).toBe("no_room");
    await a.close();
    await b.close();
    await expect
      .poll(async () => (await ada.must("GET /shares")).items[0].starts)
      .toBe(2);
    await expect.poll(() => a.start()).toBe("link_used_up");
    await expect.poll(() => c.start()).toBe("ok");
    await c.close();
    await expect.poll(() => c.start()).toBe("ok");
    const d = await browser("192.0.2.9");
    expect(await d.start()).toBe("link_used_up");

    // Revoking closes what is still open.
    const open = (await c.of("GET ")).body as Shared;
    const id = open.test?.machines[0]?.id ?? "";
    await ada.must(`DELETE /shares/${made.id}`);
    await expect.poll(() => ada.state(id)).toBe("closed");
  });
});

it("keeps tokens and passwords out of the log", async () => {
  const levels = ["info", "warn", "error"] as const;
  const spies = levels.map((level) =>
    vi.spyOn(console, level).mockImplementation(() => {}),
  );
  onTestFinished(() => spies.forEach((spy) => spy.mockRestore()));
  const { server, share, tryLink, watch, ada } = await start();
  const password = "open sesame";
  const { link, share: made } = await share({ password });
  const guest = await openLink(server, link, { password });
  await tryLink(link, { password: "wrong" });
  (await watch(guest)).socket.close();
  // Also when the server itself fails in the middle of it.
  const broken = vi
    .spyOn(server.services.shares, "open")
    .mockRejectedValue(new Error("broken"));
  expect((await tryLink(link, { password })).status).toBe(500);
  broken.mockRestore();
  await ada.must(`DELETE /shares/${made.id}`);
  const text = JSON.stringify(spies.flatMap((spy) => spy.mock.calls));
  expect(text).toContain("a request failed");
  const cookie = guest.headers.Cookie?.split("=")[1] ?? "none";
  for (const secret of [tokenOf(link), cookie, password]) {
    expect(text).not.toContain(secret);
  }
});
