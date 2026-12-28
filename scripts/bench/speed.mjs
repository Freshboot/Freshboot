// Measures how fast machines open for a person: from the click on Open to the
// first picture, to the first answer of the desktop to the mouse, and how long
// the first menu takes after that.
//
//   node scripts/bench/speed.mjs --account <file> --systems "Debian 13,Windows 11"
//
// The file has {"username", "password"} of a member. "Debian 13+Windows 11" opens
// both in one test. Options: --url, --opens <n>, --at-once <n> opens so many together, --rest <seconds> waits before each
// open and wipe, so a phone can have its next spare, --cold <command> runs before each
// open to empty the memory of the server, --window <width>x<height> is the size
// of the page and makes each machine take over a new size first, --out <file>
// keeps every number, --picture <file> gets the page when something never came,
// --most <ms> ends with 1 when p95 of the answer, or of the picture when there is
// no answer, is over it. CHROMIUM is the browser, if not the one of Playwright.
import { execSync } from "node:child_process";
import fs from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import { answers, openBrowser } from "./browser.mjs";
import { line, summary } from "./numbers.mjs";

const { values } = parseArgs({
  options: {
    url: { type: "string", default: "http://127.0.0.1:8400" },
    account: { type: "string" },
    systems: { type: "string" },
    opens: { type: "string", default: "30" },
    "at-once": { type: "string", default: "1" },
    rest: { type: "string", default: "0" },
    cold: { type: "string" },
    window: { type: "string" },
    out: { type: "string" },
    picture: { type: "string", default: "failed.png" },
    most: { type: "string" },
  },
});
const atOnce = Number(values["at-once"]);
const { browser, page, api, open, touch, menu, resizes } = await openBrowser(
  values.url,
  JSON.parse(fs.readFileSync(values.account, "utf8")),
  values.window,
);

/** Waits until nothing of the test is left, so the next one has the server. */
async function close(test) {
  const began = Date.now();
  await api.call("POST", `/tests/${test}/close`);
  for (;;) {
    const { state } = await api.call("GET", `/tests/${test}`);
    if (state === "finished") return Date.now() - began;
    await sleep(50);
  }
}

const rest = () => sleep(Number(values.rest) * 1000);

async function measure(systems, times) {
  const count = systems.length * atOnce;
  await rest();
  if (values.cold) execSync(values.cold, { stdio: "inherit" });
  const test = await open(
    systems.map(({ name }) => name),
    atOnce,
  );
  try {
    // One machine has the whole page. More of them are small pictures.
    times.picture.push(
      await page.evaluate((n) => bench.pictures(n, 60), count),
    );
    if (resizes && count === 1) {
      times.fitted.push(await page.evaluate(() => bench.fitted(60)));
    }
    const [system] = systems;
    if (count === 1 && answers[system.id]) {
      const { total, own } = await touch(system.id);
      times.answer.push(total);
      times.touch.push(own);
      if (system.form === "desktop") times.menu.push(await menu());
    }
    for (;;) {
      const { items } = await api.call("GET", `/tests/${test}/timeline`);
      const ready = items.flatMap(({ state }) =>
        state?.state === "ready" && state.timing ? [state.timing.totalMs] : [],
      );
      if (ready.length === count) {
        times.ready.push(...ready);
        break;
      }
      await sleep(200);
    }
    if (count === 1) {
      const [{ id }] = (await api.call("GET", `/tests/${test}`)).machines;
      await rest();
      const began = Date.now();
      await api.act(id, "wipe");
      while ((await api.state(id)) !== "ready") await sleep(20);
      times.wipe.push(Date.now() - began);
    }
  } catch (error) {
    // What the screen looked like tells why.
    await page.screenshot({ path: values.picture });
    throw error;
  } finally {
    times.close.push(await close(test));
  }
}

const results = [];
try {
  const { items } = await api.call("GET", "/systems");
  for (const name of values.systems.split(",")) {
    const systems = name.split("+").map((part) => {
      const system = items.find((one) => [one.id, one.name].includes(part));
      if (!system) throw new Error(`there is no system ${part}`);
      return system;
    });
    const times = {
      picture: [],
      fitted: [],
      answer: [],
      touch: [],
      menu: [],
      wipe: [],
      ready: [],
      close: [],
    };
    for (let round = 0; round < Number(values.opens); round++) {
      await measure(systems, times);
    }
    const how = `${name}, ${values.cold ? "cold" : "warm"}, ${atOnce} at once`;
    for (const [what, all] of Object.entries(times)) {
      if (all.length) console.log(line(`${how}, ${what}`, all));
    }
    results.push({ system: name, cold: !!values.cold, atOnce, times });
    const slowest = times.answer.length ? times.answer : times.picture;
    if (values.most && summary(slowest).p95 > Number(values.most)) {
      console.log(`${how}: too slow, p95 may be ${values.most} ms`);
      process.exitCode = 1;
    }
  }
} finally {
  await browser.close();
}
if (values.out) fs.writeFileSync(values.out, JSON.stringify(results, null, 2));
