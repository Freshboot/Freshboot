import { once } from "node:events";
import type { WebSocket } from "ws";
import {
  readFrame,
  writeFrame,
  type ScreenFrame,
  type Tile,
} from "../src/types/screen-protocol.ts";
import { client } from "./lib/client.ts";
import { expect, test, type Stack } from "./lib/stack.ts";

/** Opens a machine and waits until it is ready. */
async function openMachine({ server, url }: Stack) {
  const api = client(url);
  const systems = [{ system: "debian-13" }];
  const { machines } = await api.open({ name: "Protocol", systems });
  const id = machines[0]?.id ?? "";
  await expect.poll(() => api.state(id)).toBe("ready");
  return { host: server.services.hosts.get("builtin"), id };
}

/** Takes messages until one is the last, then gives them all. */
async function collect<T>(
  socket: WebSocket,
  read: (data: Buffer) => T | null,
  isLast: (message: T) => boolean,
): Promise<T[]> {
  const messages: T[] = [];
  const done = Promise.withResolvers<void>();
  const take = (data: Buffer) => {
    const message = read(data);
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

test("a machine shows its screen and reacts to the pointer", async ({
  page,
  stack,
}, info) => {
  const { host, id } = await openMachine(stack);
  const screen = await stack.server.services.streams.open(host, {
    kind: "screen",
    machine: id,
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
  await host.request("machine.close", { machine: id });
  await end;
});

test("a terminal runs a command", async ({ stack }) => {
  const { host, id } = await openMachine(stack);
  const terminal = await stack.server.services.streams.open(host, {
    kind: "terminal",
    machine: id,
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
