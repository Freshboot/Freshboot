// Films the way from a dropped installer to machines with the app open, at real
// speed, from a real server.
//
//   node scripts/screenshots/video.mjs --account admin.json --systems "Windows 11,Ubuntu 26.04" app.exe app.deb
//
// It needs Xvfb and ffmpeg. The app must not be on the server yet. The browser
// has no pointer of its own on a virtual screen, so the page gets one. Options:
// --url, --out <file>. CHROMIUM is the browser, if not the one of Playwright.
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import { chromium } from "@playwright/test";
import { signIn } from "../../e2e/lib/container.ts";

const { values, positionals: files } = parseArgs({
  allowPositionals: true,
  options: {
    url: { type: "string", default: "http://127.0.0.1:8400" },
    account: { type: "string" },
    systems: { type: "string" },
    out: { type: "string", default: "freshboot.mp4" },
  },
});
const WIDTH = 1280;
const HEIGHT = 720;
/** Room for the bars of the browser, which are not in the film. */
const BARS = 200;
const DISPLAY = ":94";
const names = values.systems.split(",");

/** An arrow that follows the mouse. */
function pointer() {
  addEventListener("DOMContentLoaded", () => {
    const arrow = document.createElement("div");
    arrow.innerHTML =
      '<svg width="20" height="28" viewBox="0 0 20 28"><path d="M1 1v21l5-5 4 9 4-2-4-8h7z" fill="#000" stroke="#fff" stroke-width="1.5"/></svg>';
    arrow.style.cssText =
      "position:fixed;left:0;top:0;z-index:2147483647;pointer-events:none";
    document.documentElement.append(arrow);
    const follow = ({ clientX, clientY }) => {
      arrow.style.transform = `translate(${clientX}px,${clientY}px)`;
    };
    for (const kind of ["mousemove", "dragover"]) {
      addEventListener(kind, follow, true);
    }
  });
}

/** Programs that must not outlive this one, also when it fails. */
const helpers = [];
process.on("exit", () => helpers.forEach((helper) => helper.kill()));

const screen = spawn("Xvfb", [
  DISPLAY,
  "-screen",
  "0",
  `${WIDTH}x${HEIGHT + BARS}x24`,
]);
helpers.push(screen);
await sleep(1000);
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM,
  headless: false,
  env: { ...process.env, DISPLAY },
  args: ["--window-position=0,0", `--window-size=${WIDTH},${HEIGHT}`],
  ignoreDefaultArgs: ["--enable-automation"],
});
const context = await browser.newContext({
  viewport: null,
  colorScheme: "dark",
});
const api = await signIn(
  values.url,
  JSON.parse(fs.readFileSync(values.account, "utf8")),
);
const at = api.cookie.indexOf("=");
await context.addCookies([
  {
    name: api.cookie.slice(0, at),
    value: api.cookie.slice(at + 1),
    url: values.url,
  },
]);
await context.addInitScript(pointer);
const page = await context.newPage();
const bars = await page.evaluate(() => outerHeight - innerHeight);
const session = await context.newCDPSession(page);
const { windowId } = await session.send("Browser.getWindowForTarget");
await session.send("Browser.setWindowBounds", {
  windowId,
  bounds: { left: 0, top: 0, width: WIDTH, height: HEIGHT + bars },
});

let place = { x: WIDTH - 200, y: HEIGHT - 100 };
/** Moves like a hand does, about half a second. */
async function move(to, step = (x, y) => page.mouse.move(x, y)) {
  const from = place;
  for (let part = 1; part <= 30; part++) {
    const done = part / 30;
    const eased = done * done * (3 - 2 * done);
    await step(
      from.x + (to.x - from.x) * eased,
      from.y + (to.y - from.y) * eased,
    );
    await sleep(16);
  }
  place = to;
}
async function middle(target) {
  await target.waitFor();
  const box = await target.boundingBox();
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}
async function click(target) {
  await move(await middle(target));
  await page.mouse.down();
  await page.mouse.up();
}

await page.goto(values.url);
const button = page.getByRole("button", { name: "Choose files" });
await button.waitFor();
await page.mouse.move(place.x, place.y);
// Files a page can drop have to come from a field first.
await page.evaluate(() => {
  const field = document.createElement("input");
  field.type = "file";
  field.multiple = true;
  field.id = "dropped";
  field.hidden = true;
  document.documentElement.append(field);
});
await page.locator("#dropped").setInputFiles(files);
const systems = page.getByRole("group", { name: "Systems" });
for (const box of await systems.getByRole("checkbox").all()) {
  if (await box.isChecked()) await box.click();
}
await page.mouse.move(place.x, place.y);
await sleep(500);

const film = spawn(
  "ffmpeg",
  `-y -loglevel error -f x11grab -framerate 30 -draw_mouse 0 -video_size ${WIDTH}x${HEIGHT} -i ${DISPLAY}+0,${bars} -c:v libx264 -preset ultrafast -qp 0 raw.mkv`.split(
    " ",
  ),
  {
    cwd: path.dirname(path.resolve(values.out)),
    stdio: ["pipe", "inherit", "inherit"],
  },
);
helpers.push(film);
const began = Date.now();
const say = (what) =>
  console.log(((Date.now() - began) / 1000).toFixed(1), what);
await sleep(1000);

const drag = (kind, x, y) =>
  page.evaluate(
    ([kind, x, y]) => {
      const dataTransfer = new DataTransfer();
      for (const file of document.querySelector("#dropped").files) {
        dataTransfer.items.add(file);
      }
      document.elementFromPoint(x, y).dispatchEvent(
        new DragEvent(kind, {
          bubbles: true,
          cancelable: true,
          clientX: x,
          clientY: y,
          dataTransfer,
        }),
      );
    },
    [kind, x, y],
  );
await drag("dragenter", place.x, place.y);
await move(await middle(button), (x, y) => drag("dragover", x, y));
await sleep(200);
await drag("drop", place.x, place.y);
say("dropped");
for (const name of names) {
  const box = systems.getByRole("checkbox", { name });
  if (!(await box.isChecked())) await click(box);
}
const open = page.getByRole("button", {
  name: `Open ${names.length} machines`,
});
await click(open);
say("opened");
await page.waitForURL(/\/tests\/(?!new)/);
const [, test] = /\/tests\/([^/]+)/.exec(page.url());
await move({ x: WIDTH - 60, y: HEIGHT - 60 });
for (let state = ""; ; await sleep(100)) {
  const { machines } = await api.call("GET", `/tests/${test}`);
  const now = machines.map((one) => one.state.state).join();
  if (now !== state) say(now);
  state = now;
  if (machines.every((one) => one.state.state === "opened")) break;
  if (Date.now() - began > 120_000) throw new Error("it took too long");
}
await sleep(4000);
film.stdin.write("q");
await once(film, "exit");
await browser.close();

const folder = path.dirname(path.resolve(values.out));
const encode = spawn(
  "ffmpeg",
  `-y -loglevel error -i ${folder}/raw.mkv -an -c:v libx264 -preset slow -crf 26 -pix_fmt yuv420p -movflags +faststart ${path.resolve(values.out)}`.split(
    " ",
  ),
  { stdio: "inherit" },
);
await once(encode, "exit");
fs.rmSync(`${folder}/raw.mkv`);
console.log(
  `${values.out} ${Math.round(fs.statSync(values.out).size / 1024)} kB`,
);
