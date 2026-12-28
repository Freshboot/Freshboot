// What a person sees in Chromium: opens machines with a click and watches the
// pixels of their screens.
import { setTimeout as sleep } from "node:timers/promises";
import { chromium } from "@playwright/test";
import { signIn } from "../../e2e/lib/container.ts";

/** Runs in the page. Notes when pixels change, with the clock of the page. */
function watchScreens() {
  const canvases = () => [
    ...document.querySelectorAll("[data-phase=live] canvas"),
  ];
  const pixels = (canvas, { x, y, width, height }) =>
    canvas.getContext("2d").getImageData(x, y, width, height).data;
  /** Calls `check` before each frame until it gives something. */
  const each = (what, check, seconds) =>
    new Promise((resolve, reject) => {
      const end = performance.now() + seconds * 1000;
      const look = () => {
        const found = check();
        if (found) resolve(found);
        else if (performance.now() > end)
          reject(new Error(`${what} never came`));
        else requestAnimationFrame(look);
      };
      look();
    });
  window.bench = {
    clickedAt: 0,
    /** From the click until so many screens show their first picture. */
    pictures: (count, seconds) =>
      each(
        "a picture",
        () => canvases().length >= count && performance.now() - bench.clickedAt,
        seconds,
      ),
    /** From the click until the machine took over the size of the window. */
    fitted: (seconds) =>
      each(
        "a new size",
        () => {
          const [canvas] = canvases();
          const fits = canvas && canvas.width !== 1280;
          return fits && performance.now() - bench.clickedAt;
        },
        seconds,
      ),
    /** Remembers how a part of the screen looks. */
    remember(part) {
      const [canvas] = canvases();
      bench.before = pixels(canvas, part);
      bench.part = part;
      bench.width = canvas.width;
    },
    /** Until that part looks different. Gives the time of the page. */
    changed: (what, seconds) =>
      each(
        what,
        () => {
          const [canvas] = canvases();
          if (!canvas || canvas.width !== bench.width) return null;
          const now = pixels(canvas, bench.part);
          // The top of a frame changes a whole line. A picture that only gets
          // sharper doesn't.
          const line = bench.part.width * 4;
          for (let start = 0; start < now.length; start += line) {
            let different = 0;
            for (let at = start; at < start + line; at += 4) {
              const by = (of) => Math.abs(now[at + of] - bench.before[at + of]);
              if (Math.max(by(0), by(1), by(2)) > 24) different++;
            }
            if (different > bench.part.width / 2) return performance.now();
          }
          return null;
        },
        seconds,
      ),
  };
  document.addEventListener(
    "click",
    (event) => {
      if (event.target.closest("button")) bench.clickedAt = performance.now();
    },
    true,
  );
}

/** The end of the frame of a selection, that grows and shrinks a little. Where it
 * starts depends on when the desktop sees the button. */
const frame = {
  from: [640, 400],
  to: [800, 540],
  part: { x: 802, y: 542, width: 20, height: 20 },
};
/** The same where the picture of Windows is light. */
const lightFrame = {
  from: [150, 250],
  to: [310, 390],
  part: { x: 312, y: 392, width: 20, height: 20 },
};
const menuPart = { x: 540, y: 190, width: 80, height: 40 };
/** What answers at once in each system, on a screen of 1280 by 800 or a phone:
 * the frame of a selection on the desktop, or a button that gets lighter. */
export const answers = {
  "debian-13": frame,
  "ubuntu-26.04": frame,
  "fedora-45": {
    from: [300, 300],
    to: [35, 768],
    part: { x: 26, y: 758, width: 20, height: 20 },
  },
  "windows-11": lightFrame,
  // A swipe up on the home screen opens the list of apps.
  "android-17-phone": {
    from: [360, 1250],
    to: [360, 600],
    part: { x: 60, y: 1050, width: 100, height: 20 },
  },
};

/** In a page of this size a machine keeps the 1280 by 800 it was saved with. */
const savedSize = "1568x920";

/** Signs in and gives a page and the API with the same account. */
export async function openBrowser(url, account, window = savedSize) {
  const api = await signIn(url, account);
  const { cookie } = api;
  const at = cookie.indexOf("=");
  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM || undefined,
  });
  const [width, height] = window.split("x").map(Number);
  const context = await browser.newContext({ viewport: { width, height } });
  await context.addCookies([
    { name: cookie.slice(0, at), value: cookie.slice(at + 1), url },
  ]);
  await context.addInitScript(watchScreens);
  const page = await context.newPage();

  // The page picks each system once. For more of one, its request asks for more.
  let copies = 1;
  await page.route("**/api/v1/tests", async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    const body = route.request().postDataJSON();
    body.systems = Array(copies).fill(body.systems).flat();
    await route.continue({ postData: body });
  });

  /** Picks systems on the New test page and clicks Open. Gives the test. */
  const open = async (names, count = 1) => {
    copies = count;
    await page.goto(`${url}/tests/new`);
    const group = page.getByRole("group", { name: "Systems" });
    await group.getByRole("checkbox").first().waitFor();
    for (const box of await group.getByRole("checkbox").all()) {
      if (await box.isChecked()) await box.click();
    }
    for (const name of names) {
      await group.getByRole("checkbox", { name }).click();
    }
    await page.getByRole("button", { name: /^Open \d/ }).click();
    await page.waitForURL(/\/tests\/(?!new)/);
    return page.url().split("/tests/")[1].split("/")[0];
  };

  /** Points at something that answers, until the screen shows it. Gives the
   * time since the click on Open and since the mouse moved. */
  const touch = async (system) => {
    const { from, to, part } = answers[system];
    const box = await page.locator("[data-phase=live] canvas").boundingBox();
    await page.evaluate((one) => bench.remember(one), part);
    const scale = box.width / (await page.evaluate(() => bench.width));
    const at = ([x, y]) => [box.x + x * scale, box.y + y * scale];
    const began = await page.evaluate(() => performance.now());
    await page.mouse.move(...at(from));
    const drags = system !== "fedora-45";
    if (drags) await page.mouse.down();
    await page.mouse.move(...at(to), { steps: 3 });
    let answered = false;
    // A hand does not stop either.
    const moves = (async () => {
      for (let more = 0; drags && !answered; more = (more + 8) % 32) {
        await page.mouse.move(...at([to[0] + more, to[1] + more]));
        await sleep(30);
      }
    })();
    try {
      return await page.evaluate(async (began) => {
        const now = await bench.changed("an answer", 20);
        return { total: now - bench.clickedAt, own: now - began };
      }, began);
    } finally {
      answered = true;
      await moves;
      await page.mouse.up();
    }
  };

  /** Opens the menu of the desktop, right after that. Gives how long it took. */
  const menu = async () => {
    const box = await page.locator("[data-phase=live] canvas").boundingBox();
    await page.mouse.move(box.x + 500, box.y + 150);
    await page.evaluate((one) => bench.remember(one), menuPart);
    const began = await page.evaluate(() => performance.now());
    await page.mouse.click(box.x + 500, box.y + 150, { button: "right" });
    return (await page.evaluate(() => bench.changed("the menu", 60))) - began;
  };

  return {
    browser,
    page,
    api,
    open,
    touch,
    menu,
    resizes: window !== savedSize,
  };
}
