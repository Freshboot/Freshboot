// Measures what Freshboot takes: the first load of the page, then processor and
// memory with nothing open, and with machines that somebody watches. Run it
// where the container runs, while nobody else uses it.
//
//   node scripts/bench/cost.mjs --account <file> --container <name> --systems "Debian 13"
//
// "Debian 13+Windows 11" opens both together. Options: --url, --at-once <n>
// machines, --seconds <n> to look each time.
// CHROMIUM is the browser, if not the one of Playwright.
import fs from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import { look, until } from "../../e2e/lib/container.ts";
import { openBrowser } from "./browser.mjs";

const { values } = parseArgs({
  options: {
    url: { type: "string", default: "http://127.0.0.1:8400" },
    account: { type: "string" },
    container: { type: "string", default: "freshboot" },
    systems: { type: "string" },
    "at-once": { type: "string", default: "1" },
    seconds: { type: "string", default: "30" },
  },
});
const { programs, shell } = look(values.container);
const atOnce = Number(values["at-once"]);

/** Processor time and memory of each kind of program. */
async function used() {
  const kinds = {};
  for (const { pid, name } of await programs()) {
    const text = await shell(
      `sed 's/.*) //' /proc/${pid}/stat; grep -E '^Rss(Anon|File|Shmem)' /proc/${pid}/status`,
    ).catch(() => "");
    if (!text) continue;
    const [stat] = text.split("\n");
    const ticks = stat.split(" ").slice(11, 13).map(Number);
    const kb = (part) =>
      Number(new RegExp(`Rss${part}:\\s+(\\d+)`).exec(text)?.[1] ?? 0);
    const kind = (kinds[name] ??= { cpu: 0, own: 0, all: 0 });
    kind.cpu += (ticks[0] + ticks[1]) / 100;
    kind.own += kb("Anon") / 1024;
    kind.all += (kb("Anon") + kb("File") + kb("Shmem")) / 1024;
  }
  return kinds;
}

async function show(what) {
  const [before, began] = [await used(), Date.now()];
  await sleep(Number(values.seconds) * 1000);
  const [after, seconds] = [await used(), (Date.now() - began) / 1000];
  console.log(what);
  for (const [name, { cpu, own, all }] of Object.entries(after)) {
    if (!before[name] || ["sh", "docker-init"].includes(name)) continue;
    const share = ((cpu - before[name].cpu) / seconds) * 100;
    console.log(
      `  ${name}: ${share.toFixed(1)} percent of a core | ${Math.round(own)} MB of its own, ${Math.round(all)} MB with shared files`,
    );
  }
}

const { browser, page, api, open } = await openBrowser(
  values.url,
  JSON.parse(fs.readFileSync(values.account, "utf8")),
);
try {
  await page.goto(values.url, { waitUntil: "networkidle" });
  const { kb, ms } = await page.evaluate(() => {
    const [start] = performance.getEntriesByType("navigation");
    // The icons of apps are as big as their makers made them.
    const files = [start, ...performance.getEntriesByType("resource")].filter(
      ({ name }) => !/\/apps\/.*\/icon/.test(name),
    );
    return {
      kb: files.reduce((sum, file) => sum + file.transferSize, 0) / 1024,
      ms: performance.getEntriesByName("first-contentful-paint")[0].startTime,
    };
  });
  console.log(
    `the first load is ${Math.round(kb)} KB and shows after ${Math.round(ms)} ms`,
  );
  await page.goto("about:blank");
  await sleep(10_000);
  await show("nothing is open");
  const { items } = await api.call("GET", "/systems");
  for (const name of values.systems.split(",")) {
    const names = name
      .split("+")
      .map((part) => items.find(({ id }) => id === part)?.name ?? part);
    const test = await open(names, atOnce);
    const count = names.length * atOnce;
    await page.evaluate((n) => bench.pictures(n, 120), count);
    // What a system does after it opened is over by then.
    await sleep(20_000);
    await show(`${atOnce} of ${name}, on the page`);
    await api.call("POST", `/tests/${test}/close`);
    await until(
      "it is closed",
      async () =>
        (await api.call("GET", `/tests/${test}`)).state === "finished",
    );
  }
} finally {
  await browser.close();
}
