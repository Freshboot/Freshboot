import { createHash } from "node:crypto";
import { once } from "node:events";
import type { WebSocket } from "ws";
import type { MachineState } from "../src/types/machines.ts";
import {
  readFrame,
  writeFrame,
  type ScreenFrame,
  type Tile,
} from "../src/types/screen-protocol.ts";
import { expect, test, type Stack } from "./lib/stack.ts";

/** Opens a machine and waits until it is ready. */
async function openMachine({ server }: Stack, machine: string) {
  const host = server.services.hosts.get("builtin");
  const states: MachineState[] = [];
  const ready = Promise.withResolvers<void>();
  server.services.hosts.news.on("machine.state", (_, state) => {
    if (state.machine !== machine) return;
    states.push(state);
    if (state.state === "ready") ready.resolve();
  });
  await host.request("machine.open", {
    machine,
    system: "debian-13",
    size: { cpus: 2, memoryMb: 2048 },
    display: { width: 1280, height: 800 },
    network: { mode: "internet", allow: [], block: [], conditions: {} },
    limits: {},
    record: false,
    timeZone: "America/Chicago",
    locale: "en-US",
  });
  await ready.promise;
  return { host, states };
}

/** Takes messages until one is the last, then gives them all. */
async function collect<T>(
  socket: WebSocket,
  read: (data: Buffer, isBinary: boolean) => T | null,
  isLast: (message: T) => boolean,
): Promise<T[]> {
  const messages: T[] = [];
  const done = Promise.withResolvers<void>();
  const take = (data: Buffer, isBinary: boolean) => {
    const message = read(data, isBinary);
    if (message === null) return;
    messages.push(message);
    if (isLast(message)) done.resolve();
  };
  socket.on("message", take);
  socket.resume();
  await done.promise;
  socket.off("message", take);
  return messages;
}

test("a machine opens, installs an app and closes", async ({ stack }) => {
  const { host, states } = await openMachine(stack, "m_1");
  const installed = await host.request("machine.install", {
    machine: "m_1",
    file: {
      name: "notes_1.0_amd64.deb",
      size: 1000,
      sha256: "0".repeat(64),
      path: "/host/v1/files/none",
    },
    mode: "quiet",
    arguments: [],
    timeoutSeconds: 60,
  });
  const app = installed.apps[0];
  expect(app).toBeDefined();
  const launched = await host.request("machine.launch", {
    machine: "m_1",
    target: { kind: "app", id: app?.id ?? "" },
    arguments: [],
    timeoutSeconds: 30,
  });
  expect(launched).toEqual({ outcome: "opened" });
  await host.request("machine.close", { machine: "m_1" });
  await expect.poll(() => states.at(-1)?.state).toBe("closed");
  expect(states.map(({ state }) => state)).toEqual([
    "starting",
    "ready",
    "copying",
    "installing",
    "ready",
    "opening",
    "opened",
    "closing",
    "closed",
  ]);
  expect((await host.request("machine.list", {})).machines).toEqual([]);
});

test("a machine shows its screen and reacts to the pointer", async ({
  page,
  stack,
}, info) => {
  const { host } = await openMachine(stack, "m_1");
  const screen = await stack.server.services.streams.open(host, {
    kind: "screen",
    machine: "m_1",
  });
  screen.send(
    writeFrame({
      type: "viewer",
      control: { type: "start", modes: ["tiles"], audio: false, maxFps: 30 },
    }),
  );
  const isPicture = (frame: ScreenFrame) =>
    frame.type === "tiles" && !frame.more;
  const first = await collect(screen, readFrame, isPicture);
  expect(first.find(({ type }) => type === "size")).toMatchObject({
    width: 1280,
    height: 800,
  });

  // Draws the tiles like the real viewer will, so a person can look too.
  await page.setContent('<canvas width="1280" height="800"></canvas>');
  const draw = (frames: ScreenFrame[]) =>
    page.evaluate(
      async (tiles) => {
        const canvas = document.querySelector("canvas");
        const context = canvas?.getContext("2d");
        if (!canvas || !context) throw new Error("no canvas");
        for (const { x, y, url } of tiles) {
          const image = new Image();
          image.src = url;
          await image.decode();
          context.drawImage(image, x, y);
        }
        return canvas.toDataURL();
      },
      frames
        .flatMap((frame): Tile[] => (frame.type === "tiles" ? frame.tiles : []))
        .map(({ x, y, format, data }) => ({
          x,
          y,
          url: `data:image/${format};base64,${Buffer.from(data).toString("base64")}`,
        })),
    );
  const before = await draw(first);

  const moved = collect(screen, readFrame, isPicture);
  screen.send(writeFrame({ type: "pointer", x: 300, y: 300, buttons: 1 }));
  const after = await draw(await moved);
  expect(after).not.toBe(before);
  await info.attach("screen", {
    body: await page.locator("canvas").screenshot(),
    contentType: "image/png",
  });

  const end = collect(
    screen,
    readFrame,
    (frame) => frame.type === "control" && frame.control.type === "ended",
  );
  await host.request("machine.close", { machine: "m_1" });
  await end;
});

test("a screenshot comes over as an artifact", async ({ stack }) => {
  const { host } = await openMachine(stack, "m_1");
  const { artifact } = await host.request("machine.screenshot", {
    machine: "m_1",
  });
  const stream = await stack.server.services.streams.open(host, {
    kind: "artifact",
    artifact: artifact.id,
    offset: 0,
  });
  const parts = await collect(
    stream,
    (data, isBinary) => (isBinary ? data : JSON.parse(data.toString())),
    (part) => !Buffer.isBuffer(part),
  );
  const content = Buffer.concat(parts.filter((part) => Buffer.isBuffer(part)));
  const sha256 = createHash("sha256").update(content).digest("hex");
  expect(parts.at(-1)).toEqual({ type: "end", size: artifact.size, sha256 });
  expect(sha256).toBe(artifact.sha256);
  await host.request("artifact.delete", { artifact: artifact.id });
  expect(await host.request("artifact.list", {})).toEqual({ artifacts: [] });
});

test("a terminal runs a command", async ({ stack }) => {
  const { host } = await openMachine(stack, "m_1");
  const terminal = await stack.server.services.streams.open(host, {
    kind: "terminal",
    machine: "m_1",
    as: "user",
    cols: 80,
    rows: 24,
  });
  let shown = "";
  terminal.on("message", (data) => (shown += data.toString()));
  terminal.resume();
  terminal.send(Buffer.from("echo hello\r"));
  await expect.poll(() => shown).toContain("\r\nhello\r\n");
  const closed = once(terminal, "close");
  terminal.send(Buffer.from("exit\r"));
  await closed;
  expect(shown).toContain('"exitCode":0');
});

test("a machine that is not there is a clear problem", async ({ stack }) => {
  const host = stack.server.services.hosts.get("builtin");
  const missing = { code: "not_found" };
  await expect(
    host.request("machine.close", { machine: "m_9" }),
  ).rejects.toMatchObject(missing);
  await expect(
    stack.server.services.streams.open(host, {
      kind: "screen",
      machine: "m_9",
    }),
  ).rejects.toMatchObject(missing);
});
