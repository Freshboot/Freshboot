import { once } from "node:events";
import { expect, it } from "vitest";
import { writeFrame } from "../../../types/screen-protocol.ts";
import { openScreen, person, playHost } from "../lib/machines.ts";
import { refusal, testServer } from "../lib/server.ts";

const typed = (text: string) => ({ type: "text", text }) as const;
const release = Buffer.from(writeFrame({ type: "release" }));
const bytes = (text: string) => Buffer.from(writeFrame(typed(text)));

/** Ada has a machine, Bob is a member and Vera only a viewer. */
async function start(more: object = {}) {
  const server = await testServer({ dev: false });
  const host = playHost();
  await host.connect(server);
  const accounts = {
    ada: await server.account("member", "ada"),
    root: await server.account("admin", "root"),
    bob: await server.account("member", "bob"),
    vera: await server.account("viewer", "vera"),
  };
  const ada = person(server, accounts.ada.headers);
  const test = await ada.open(1, more);
  const id = test.machines[0]?.id ?? "";
  await expect.poll(() => ada.state(id)).toBe("ready");
  /** Opens a screen and gives both ends of it. */
  const watch = async (who: keyof typeof accounts, headers?: object) => {
    const before = host.screens.length;
    const screen = await openScreen(server, id, {
      ...(headers ?? accounts[who].headers),
    } as Record<string, string>);
    await expect.poll(() => host.screens.length).toBe(before + 1);
    const side = host.screens.at(-1);
    if (!side) throw new Error("no stream");
    if (side.socket.readyState !== side.socket.OPEN) {
      await once(side.socket, "open");
    }
    return { ...screen, host: side };
  };
  return { server, host, accounts, ada, test, id, watch };
}

it("shows the screen to everyone and takes input from one", async () => {
  const { ada, id, watch } = await start();
  const [owner, vera] = [await watch("ada"), await watch("vera")];
  expect(owner.said[0]).toEqual({
    type: "access",
    control: false,
    mayControl: true,
  });
  expect(vera.said[0]).toEqual({
    type: "access",
    control: false,
    mayControl: false,
  });
  const picture = Buffer.from([1, 2, 3]);
  vera.host.socket.send(picture);
  await expect.poll(() => vera.frames).toEqual([picture]);
  expect(owner.frames).toEqual([]);

  // Nobody is in control before they ask for it.
  owner.send(typed("early"));
  owner.send({ type: "wantControl", take: true });
  await expect.poll(owner.access).toMatchObject({ control: true });
  await expect
    .poll(vera.access)
    .toEqual({ type: "access", control: false, by: "ada", mayControl: false });
  owner.send(typed("hello"));
  await expect.poll(() => owner.host.got).toEqual([bytes("hello")]);
  expect(await ada.machine(id)).toMatchObject({
    control: { name: "ada" },
    viewers: 2,
  });

  owner.send({ type: "wantControl", take: false });
  await expect.poll(vera.access).not.toHaveProperty("by");
  vera.socket.close();
  await expect
    .poll(() => ada.machine(id))
    .toMatchObject({ control: null, viewers: 1 });
});

it("never lets input of a watcher through", async () => {
  const { watch } = await start();
  const vera = await watch("vera");
  const seen = { type: "seen", sequence: 7 } as const;
  const frames = [
    { type: "wantControl", take: true },
    typed("bad"),
    { type: "key", code: 30, down: true },
    { type: "pointer", x: 1, y: 1, buttons: 1 },
    { type: "release" },
    { type: "setClipboard", text: "bad" },
    { type: "setSize", width: 800, height: 600, scalePercent: 100 },
  ] as const;
  for (const frame of frames) vera.send(frame);
  vera.socket.send(Buffer.from([]));
  vera.socket.send(Buffer.from([0x07, 1]));
  vera.socket.send(Buffer.from([0x99, 1]));
  vera.socket.send("text");
  vera.send({ type: "viewer", control: seen });
  await expect.poll(() => vera.host.got.length).toBeGreaterThan(0);
  expect(vera.host.got).toEqual([
    Buffer.from(writeFrame({ type: "viewer", control: seen })),
  ]);
});

it("lets two people take control from each other", async () => {
  const { server, accounts, id, watch } = await start();
  const [ada, root] = [await watch("ada"), await watch("root")];
  for (const _ of [1, 2, 3]) {
    ada.send({ type: "wantControl", take: true });
    await expect.poll(ada.access).toMatchObject({ control: true });
    root.send({ type: "wantControl", take: true });
    await expect.poll(root.access).toMatchObject({ control: true });
    await expect.poll(ada.access).toMatchObject({ control: false, by: "root" });
  }
  ada.send(typed("late"));
  root.send(typed("mine"));
  await expect.poll(() => root.host.got.at(-1)).toEqual(bytes("mine"));
  // What Ada still held is let go of each time, and nothing else came.
  expect(ada.host.got).toEqual([release, release, release]);

  const type = (who: "ada" | "root") =>
    person(server, accounts[who].headers).ask(`POST /machines/${id}/input`, {
      events: [{ type: "text", text: "x" }],
    });
  expect(await type("ada")).toMatchObject({
    status: 409,
    body: { error: { code: "conflict" } },
  });
  expect((await type("root")).status).toBe(204);
});

it("cuts the stream when the access ends", async () => {
  const { server, accounts, ada, test, watch } = await start();
  const { users, sessions, keys } = server.services;
  const byKey = await watch("bob", accounts.bob.key.headers);
  const [owner, bob, vera] = [
    await watch("ada"),
    await watch("bob"),
    await watch("vera"),
  ];
  owner.send({ type: "wantControl", take: true });
  await expect.poll(owner.access).toMatchObject({ control: true });

  keys.remove(accounts.bob.key.id);
  await expect.poll(byKey.closeCode).toBe(1008);
  await ada.must(`PATCH /tests/${test.id}`, { private: true });
  await expect.poll(bob.closeCode).toBe(1008);
  await expect.poll(vera.closeCode).toBe(1008);
  await expect.poll(() => bob.host.socket.readyState).toBe(3);

  // The input that is already on the way must not count any more.
  const before = owner.host.got.length;
  users.change(accounts.ada.user.id, { role: "viewer" });
  sessions.end(accounts.ada.user.id, accounts.ada.sessionId);
  owner.send(typed("too late"));
  await expect.poll(owner.closeCode).toBe(1008);
  expect(
    owner.host.got.slice(before).filter((frame) => !frame.equals(release)),
  ).toEqual([]);
});

it("does not open for those who can't see the machine", async () => {
  const { server, accounts, id, ada, host } = await start({ private: true });
  const url = `${server.ws}/ws/v1/machines/${id}/screen`;
  expect(await refusal(url)).toBe(401);
  expect(await refusal(url, accounts.bob.headers)).toBe(404);
  expect(await refusal(url.replace(id, "m_1"), accounts.ada.headers)).toBe(404);
  await ada.must(`POST /machines/${id}/close`);
  await expect.poll(() => ada.state(id)).toBe("closed");
  expect(await refusal(url, accounts.ada.headers)).toBe(409);
  expect(host.screens).toEqual([]);
});

it("says why a screen ends", async () => {
  const { watch } = await start();
  const [good, bad] = [await watch("ada"), await watch("ada")];
  good.host.socket.close(1000);
  await expect.poll(good.closeCode).toBe(1000);
  expect(good.said.some(({ type }) => type === "ended")).toBe(false);
  bad.host.socket.terminate();
  await expect.poll(bad.closeCode).toBe(1000);
  expect(bad.said.at(-1)).toMatchObject({ type: "ended", code: "host_lost" });
});

it("slows the host down for a browser that does not read", async () => {
  const { watch } = await start();
  const screen = await watch("ada");
  screen.socket.pause();
  const part = Buffer.alloc(256 * 1024, 1);
  const total = 200;
  let sent = 0;
  for (let i = 0; i < total; i += 1) {
    screen.host.socket.send(part, () => (sent += 1));
  }
  // Only the buffers in between fill up, the rest stays with the host.
  await expect
    .poll(async () => {
      const before = sent;
      await new Promise((done) => setTimeout(done, 100));
      return sent === before;
    })
    .toBe(true);
  expect(sent).toBeLessThan(total / 2);
  screen.socket.resume();
  await expect.poll(() => screen.frames.length, { timeout: 5000 }).toBe(total);
});

it("shows the screen of a machine that still starts", async () => {
  const server = await testServer();
  const host = playHost({
    answers: {
      "machine.open": ({ machine }: { machine: string }) => {
        host.machines.set(machine, { run: 1, states: [] });
        host.say(machine, { state: "starting" });
        return {};
      },
    },
  });
  await host.connect(server);
  const me = person(server);
  const id = (await me.open(1)).machines[0]?.id ?? "";
  await expect.poll(() => me.state(id)).toBe("starting");
  const screen = await openScreen(server, id);
  await expect.poll(() => host.screens.length).toBe(1);
  screen.send({ type: "wantControl", take: true });
  await expect.poll(screen.access).toMatchObject({ control: true });
  screen.send(typed("early"));
  await expect.poll(() => host.screens[0]?.got).toEqual([bytes("early")]);
});
