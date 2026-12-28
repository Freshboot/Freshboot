import type { Locator, Page, WebSocket } from "@playwright/test";
import { keyCodes } from "../src/types/keys.ts";
import { client } from "./lib/client.ts";
import { expect, test, type Stack } from "./lib/stack.ts";

const LINUX = [0x3b, 0x2e, 0x5a, 0xff];
const POINTER = [0xff, 0xc1, 0x07, 0xff];

/** Opens a machine of the fake host and shows it on the gallery page. */
async function show(stack: Stack, page: Page, more = "", system = "debian-13") {
  const api = client(stack.url);
  const { machines } = await api.open({
    name: "Screen",
    systems: [{ system }],
  });
  const id = machines[0]?.id ?? "";
  await expect.poll(() => api.state(id), { timeout: 15_000 }).toBe("ready");
  const sent = listen(page);
  await page.goto(`/?gallery&only=screen&machine=${id}${more}`);
  const screen = page.locator("[data-takes-keys]");
  return { api, id, screen, sent };
}

/** What the page says to the machine, as short lines. */
function listen(page: Page): string[] {
  const names = new Map(
    Object.entries(keyCodes).map(([name, code]) => [code, name]),
  );
  const sent: string[] = [];
  page.on("websocket", (socket: WebSocket) =>
    socket.on("framesent", ({ payload }) => {
      const data = Buffer.from(payload);
      const text = (from: number) => data.subarray(from).toString();
      const [type, kind] = data;
      if (type === 0x11) sent.push(`clipboard ${text(1)}`);
      if (type === 0x12) {
        sent.push(`size ${data.readUInt16BE(1)}x${data.readUInt16BE(3)}`);
      }
      if (type === 0x20) sent.push(text(1));
      if (type !== 0x10) return;
      if (kind === 1) {
        const name = names.get(data.readUInt16BE(3));
        sent.push(`${data[2] ? "down" : "up"} ${name}`);
      }
      if (kind === 2) {
        const [x, y] = [data.readUInt16BE(2), data.readUInt16BE(4)];
        sent.push(`pointer ${x},${y} ${data[6]}`);
      }
      if (kind === 3) {
        sent.push(`wheel ${data.readInt16BE(2)},${data.readInt16BE(4)}`);
      }
      if (kind === 4) sent.push(`touch ${data[2]} ${data[3]}`);
      if (kind === 5) sent.push(`text ${text(2)}`);
      if (kind === 6) sent.push(`button ${data[2]} ${data[3]}`);
      if (kind === 7) sent.push("release");
    }),
  );
  return sent;
}

const isLive = (screen: Locator) =>
  expect(screen).toHaveAttribute("data-phase", "live", { timeout: 15_000 });
const hasControl = (screen: Locator, control = true) =>
  expect(screen).toHaveAttribute("data-control", String(control));

/** The color of one pixel of the picture, in pixels of the machine. */
const colorAt = (page: Page, x: number, y: number) =>
  page.evaluate(
    ([x = 0, y = 0]) => {
      const canvas = document.querySelector("canvas");
      return [
        ...(canvas?.getContext("2d")?.getImageData(x, y, 1, 1).data ?? []),
      ];
    },
    [x, y],
  );

const statsOf = (page: Page, name: string) =>
  page.locator("[data-stats]").getAttribute(`data-${name}`);

test("shows the machine, sharp and in the size of the space", async ({
  stack,
  page,
}) => {
  const { screen, sent } = await show(stack, page);
  await isLive(screen);
  await hasControl(screen);
  const box = await screen.boundingBox();
  const wanted = `size ${box?.width}x${Math.floor(box?.height ?? 0)}`;
  await expect.poll(() => sent).toContain(wanted);
  await expect
    .poll(() => page.locator("canvas").evaluate((one) => one.clientWidth))
    .toBe(box?.width);
  await expect.poll(() => colorAt(page, 400, 20)).toEqual(LINUX);

  await page.setViewportSize({ width: 1000, height: 640 });
  await expect
    .poll(() => page.locator("canvas").evaluate((one) => one.clientWidth))
    .toBe(1000);
});

test("keys and the pointer arrive", async ({ stack, page }) => {
  const { screen, sent } = await show(stack, page);
  await isLive(screen);
  await hasControl(screen);
  const box = await screen.boundingBox();
  if (!box) throw new Error("the screen has no size");
  await expect.poll(() => colorAt(page, 300, 300)).toEqual(LINUX);
  await page.mouse.move(box.x + 300, box.y + 300);
  await expect.poll(() => colorAt(page, 300, 300)).toEqual(POINTER);
  await page.mouse.click(box.x + 300, box.y + 300, { button: "right" });
  expect(sent.join("\n")).toMatch(/pointer 300,(299|300) 4/);
  await page.mouse.wheel(0, 100);
  await expect.poll(() => sent).toContain("wheel 0,120");

  sent.length = 0;
  await page.keyboard.press("a");
  await page.keyboard.press("Tab");
  await expect
    .poll(() => sent.filter((line) => /down|up/.test(line)))
    .toEqual(["down KeyA", "up KeyA", "down Tab", "up Tab"]);
  await expect(screen).toBeFocused();

  // Leaves the screen, and what was held is let go.
  sent.length = 0;
  await page.keyboard.press("Control+Shift+F6");
  await expect.poll(() => sent).toContain("release");
  expect(sent).not.toContain("down F6");
  const keys = page.getByRole("button", { name: "Keys" });
  await expect(keys).toBeFocused();

  await keys.click();
  await page.getByRole("menuitem", { name: "Ctrl+Alt+Del" }).click();
  await expect.poll(() => sent).toContain("up Delete");
  await expect(screen).toBeFocused();
});

test("no key stays down when the page is left or the connection breaks", async ({
  stack,
  page,
}) => {
  const { screen, sent } = await show(stack, page);
  await isLive(screen);
  await hasControl(screen);
  await page.keyboard.down("Shift");
  await expect.poll(() => sent).toContain("down ShiftLeft");
  await page.evaluate(() => window.dispatchEvent(new Event("blur")));
  await expect.poll(() => sent).toContain("release");
  await page.keyboard.up("Shift");

  await stack.stopHost();
  await expect(screen).not.toHaveAttribute("data-phase", "live");
  await expect(page.locator("[data-slot=connection-screen]")).toBeVisible();
  await expect(screen).toHaveCSS("opacity", "0.4");
  await hasControl(screen, false);
});

test("comes back by itself when the server was away", async ({
  stack,
  page,
}) => {
  const { screen } = await show(stack, page);
  await isLive(screen);
  await hasControl(screen);
  await stack.restartServer();
  await expect(screen).not.toHaveAttribute("data-phase", "live");
  await isLive(screen);
  await hasControl(screen);
  await expect(screen).toHaveCSS("opacity", "1");
});

test("says when the machine is closed", async ({ stack, page }) => {
  const { api, id, screen } = await show(stack, page);
  await isLive(screen);
  await api.call("POST", `/machines/${id}/close`);
  await expect(screen).toHaveAttribute("data-phase", "closed");
  await expect(page.getByText("This machine is closed").first()).toBeVisible();
});

test("pastes text and takes files", async ({ stack, page }) => {
  const { screen, sent } = await show(stack, page);
  await isLive(screen);
  await hasControl(screen);
  await page.getByRole("button", { name: "Clipboard" }).click();
  await page.getByLabel("Text for the machine").fill("Grüße 👋");
  await page.getByRole("button", { name: "Send to the machine" }).click();
  await expect.poll(() => sent).toContain("clipboard Grüße 👋");
  await expect(screen).toBeFocused();

  // Copied on this computer, pasted in the machine. The text goes first.
  await page.evaluate(() => {
    const box = document.createElement("textarea");
    box.id = "copy";
    box.value = "from here";
    document.body.append(box);
    box.select();
  });
  await page.locator("#copy").press("Control+c");
  await screen.focus();
  sent.length = 0;
  await page.keyboard.press("Control+v");
  await expect.poll(() => sent).toContain("up KeyV");
  expect(sent.filter((line) => /clip|KeyV/.test(line))).toEqual([
    "clipboard from here",
    "down KeyV",
    "up KeyV",
  ]);

  await screen.evaluate((surface) => {
    const dataTransfer = new DataTransfer();
    dataTransfer.items.add(new File(["x"], "app.deb"));
    surface.dispatchEvent(
      new DragEvent("drop", { dataTransfer, bubbles: true, cancelable: true }),
    );
  });
  await expect(page.locator("[data-files]")).toHaveText("app.deb");
});

/** Installs and opens the app that plays a film with sound. */
async function playFilm(api: ReturnType<typeof client>, id: string) {
  const { id: file } = await api.upload("video.deb", Buffer.alloc(1000, 1));
  const installed = await api.act(id, "install", { file });
  const { apps } = installed.result as { apps: { id: string }[] };
  await api.act(id, "launch", { target: { kind: "app", id: apps[0]?.id } });
}

test("plays a film with sound", async ({ stack, page, browserName }) => {
  const { api, id, screen } = await show(stack, page);
  await isLive(screen);
  await playFilm(api, id);
  await page.getByRole("button", { name: "Show numbers" }).click();
  await expect
    .poll(async () => Number(await statsOf(page, "fps")))
    .toBeGreaterThan(10);
  expect(await statsOf(page, "mode")).toBe("video");
  await page.getByRole("button", { name: "Turn sound on" }).click();
  await expect(page.getByRole("button", { name: "Sound" })).toBeVisible();
  // Without a sound card Firefox plays nothing, and CI has none.
  if (browserName === "firefox") return;
  await expect
    .poll(async () => Number(await statsOf(page, "peak")))
    .toBeGreaterThan(0.01);
});

test("goes on with tiles when video can't be decoded", async ({
  stack,
  page,
}) => {
  await page.addInitScript(() => {
    if (!("VideoDecoder" in window)) return;
    VideoDecoder.prototype.decode = () => {
      throw new DOMException("no", "EncodingError");
    };
  });
  const { api, id, screen, sent } = await show(stack, page);
  await isLive(screen);
  await playFilm(api, id);
  await expect.poll(() => sent.join()).toContain('"modes":["tiles"]');
  await page.getByRole("button", { name: "Show numbers" }).click();
  await expect.poll(() => statsOf(page, "mode")).toBe("tiles");
  await expect
    .poll(async () => Number(await statsOf(page, "fps")))
    .toBeGreaterThan(5);
});

test("uses tiles on plain HTTP and says what HTTPS would give", async ({
  stack,
  page,
}) => {
  await page.addInitScript(() =>
    Object.defineProperty(window, "isSecureContext", { value: false }),
  );
  const { screen, sent } = await show(stack, page);
  await isLive(screen);
  expect(sent.join()).toContain('"modes":["tiles"]');
  const sound = page.getByRole("button", {
    name: "Sound and smooth video need HTTPS",
  });
  await expect(sound).toHaveAttribute("aria-disabled", "true");
  await sound.hover();
  await expect(page.getByRole("tooltip")).toContainText("HTTPS");
});

test("another window can take over, and it is said", async ({
  stack,
  page,
}) => {
  const { api, id, screen, sent } = await show(stack, page);
  await isLive(screen);
  await hasControl(screen);
  const other = await api.watch(id, () => {});
  other.send({ type: "wantControl", take: true });
  await hasControl(screen, false);
  await expect(page.getByText("You use it in another window")).toBeVisible();
  sent.length = 0;
  await screen.click();
  await page.keyboard.press("a");
  expect(sent).not.toContain("down KeyA");
  await page.getByRole("button", { name: "Take over" }).click();
  await hasControl(screen);
  await page.keyboard.press("a");
  await expect.poll(() => sent).toContain("down KeyA");
});

test("the wall gets a small picture a few times a second", async ({
  stack,
  page,
}) => {
  const { sent } = await show(stack, page, "&small");
  const small = page.getByRole("img", { name: "Screen of Sample" });
  await expect(small).toHaveAttribute("data-phase", "live");
  expect(sent[0]).toBe(
    '{"type":"start","modes":["tiles"],"audio":false,"maxFps":2,"maxWidth":480}',
  );
  await expect
    .poll(() => page.locator("canvas").evaluate((one) => one.clientWidth > 0))
    .toBe(true);
});

test("the settings of a phone show what the phone says", async ({
  stack,
  page,
}) => {
  const { id, screen } = await show(
    stack,
    page,
    "&form=phone",
    "android-17-phone",
  );
  await hasControl(screen);
  const settings = async () => {
    const response = await fetch(`${stack.url}/api/v1/machines/${id}/phone`);
    return (await response.json()) as unknown;
  };
  await page.getByRole("button", { name: "Phone settings" }).click();
  await page.getByRole("switch", { name: "Dark mode" }).click();
  await expect(page.getByRole("switch", { name: "Dark mode" })).toBeChecked();
  const place = page.getByRole("textbox", { name: "Location" });
  await place.fill("nowhere");
  await page.getByRole("button", { name: "Set location" }).click();
  await expect(page.getByRole("alert")).toBeVisible();
  await place.fill("52.52, 13.405");
  await page.getByRole("button", { name: "Set location" }).click();
  await expect.poll(settings).toEqual({
    dark: true,
    fontScale: 1,
    locale: "en-US",
    location: { latitude: 52.52, longitude: 13.405 },
  });
  await page.keyboard.press("Escape");
  await expect(screen).toBeFocused();
});

test.describe("on a phone", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

  test("fingers and the on screen keyboard work", async ({ stack, page }) => {
    const { screen, sent } = await show(stack, page);
    await isLive(screen);
    await hasControl(screen);
    const box = await screen.boundingBox();
    if (!box) throw new Error("the screen has no size");
    await page.touchscreen.tap(box.x + 100, box.y + 100);
    await expect.poll(() => sent.join()).toMatch(/pointer \d+,\d+ 1,pointer/);

    await page.getByRole("button", { name: "Keyboard" }).click();
    const typing = page.getByLabel("Type into the machine");
    await expect(typing).toBeFocused();
    sent.length = 0;
    await page.keyboard.insertText("Grüße 👋🏽");
    await expect.poll(() => sent).toContain("text Grüße 👋🏽");
    await page.keyboard.press("Backspace");
    await expect.poll(() => sent).toContain("down Backspace");
    await page.getByRole("button", { name: "Ctrl" }).click();
    await page.keyboard.insertText("c");
    await expect
      .poll(() => sent.filter((line) => /^(down|up)/.test(line)).slice(-4))
      .toEqual(["down ControlLeft", "down KeyC", "up KeyC", "up ControlLeft"]);
    await expect(typing).toBeFocused();
    expect(sent.join()).not.toContain("size");
  });

  test("Android gets fingers, buttons and its shape", async ({
    stack,
    page,
  }) => {
    const { screen, sent } = await show(
      stack,
      page,
      "&form=phone",
      "android-17-phone",
    );
    await isLive(screen);
    await hasControl(screen);
    const box = await screen.boundingBox();
    if (!box) throw new Error("the screen has no size");
    expect(box.width / box.height).toBeCloseTo(540 / 1200, 1);
    await page.touchscreen.tap(box.x + 100, box.y + 100);
    await expect.poll(() => sent).toContain("touch 0 0");
    await expect.poll(() => sent).toContain("touch 0 2");
    await page.getByRole("button", { name: "Rotate" }).click();
    await expect.poll(() => sent).toContain("button 7 1");
    await expect
      .poll(async () => {
        const now = await screen.boundingBox();
        return now && now.width > now.height;
      })
      .toBe(true);
    expect(sent.join()).not.toContain("size");
  });
});
