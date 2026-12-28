// Takes the pictures of the README, the home page and the docs from a real
// server, in dark and light at double density.
//
//   node scripts/screenshots/run.mjs --account admin.json --app https://github.com/o/r wall result
//
// The file has {"username", "password"} of an admin. Use a server of its own: the
// pictures show its accounts, hosts and tests. Without names it takes all of
// them. Options: --url, --out <folder>, --app <link to a release with files for
// every system>, --clicks "windows-11=0.4,0.7" clicks there in the screen (parts
// of its width and height), for what a system asks when the app opens the first
// time. CHROMIUM is the browser, if not the one of Playwright.
import fs from "node:fs";
import { parseArgs } from "node:util";
import { chromium } from "@playwright/test";
import { signIn, until } from "../../e2e/lib/container.ts";
import { taker } from "./take.mjs";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    url: { type: "string", default: "http://127.0.0.1:8400" },
    account: { type: "string" },
    out: { type: "string", default: "pictures" },
    app: { type: "string" },
    clicks: { type: "string", multiple: true, default: [] },
  },
});
const account = JSON.parse(fs.readFileSync(values.account, "utf8"));
const api = await signIn(values.url, account);
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM,
});
const take = await taker(browser, values.out);

const WINDOWS = "windows-11";
const UBUNTU = "ubuntu-26.04";
const DEBIAN = "debian-13";
const PHONE = "android-17-phone";

/** The build of the app, added once. */
async function findBuild() {
  const { items: apps } = await api.call("GET", "/apps");
  if (!apps.length) await api.call("POST", "/builds", { link: values.app });
  return until(
    "the build",
    async () => {
      // Its name comes from the files, so it is only right in the end.
      const [app] = (await api.call("GET", "/apps")).items;
      const [build] = (await api.call("GET", `/apps/${app.id}/builds`)).items;
      return build?.state === "ready" && { ...build, app };
    },
    300,
  );
}

/** A page of a signed in person. */
async function openPage(path, { width = 1440, height = 900 } = {}) {
  const context = await browser.newContext({
    viewport: { width, height },
    deviceScaleFactor: 2,
  });
  const at = api.cookie.indexOf("=");
  await context.addCookies([
    {
      name: api.cookie.slice(0, at),
      value: api.cookie.slice(at + 1),
      url: values.url,
    },
  ]);
  const page = await context.newPage();
  await page.goto(values.url + path);
  return page;
}

/** Opens a test and waits until every machine is in one of the states. */
async function openTest(systems, more = {}, states = ["opened"]) {
  const build = await findBuild();
  const test = await api.open({
    name: `${build.app.name} ${build.version}`,
    build: build.id,
    systems: systems.map((system) => ({ system })),
    ...more,
  });
  await until(
    `${systems} to be ${states}`,
    async () => {
      const { machines } = await api.call("GET", `/tests/${test.id}`);
      const failed = machines.find(({ failure }) => failure);
      if (failed) throw new Error(failed.failure.message);
      return machines.every(({ state }) => states.includes(state.state));
    },
    900,
  );
  return test;
}

/** The app draws itself for a moment after its window is there. */
const settled = (page) => page.waitForTimeout(8000);
const live = (page, count = 1) =>
  page.waitForFunction(
    (wanted) =>
      document.querySelectorAll("[data-phase=live] canvas").length >= wanted,
    count,
  );
const closeTest = async ({ id }) => {
  await api.call("POST", `/tests/${id}/close`);
  await until("the end of the test", async () => {
    const { state } = await api.call("GET", `/tests/${id}`);
    return state === "finished";
  });
};

/** Answers what the systems ask when the app opens, like a person would. */
async function answer(test) {
  for (const click of values.clicks) {
    const [system, at] = click.split("=");
    const machine = test.machines.find((one) => one.system.id === system);
    if (!machine) continue;
    const page = await openPage(`/tests/${test.id}/${machine.id}`);
    await live(page);
    await settled(page);
    const screen = await page.locator("[data-phase=live] canvas").boundingBox();
    const [x, y] = at.split(",").map(Number);
    await page.mouse.click(
      screen.x + x * screen.width,
      screen.y + y * screen.height,
    );
    await page.waitForTimeout(2000);
    await page.close();
  }
}

/** One machine with the panel beside it on a tab. */
async function machinePage(test, tab, size) {
  const page = await openPage(`/tests/${test.id}/${test.machines[0].id}`, size);
  await live(page);
  if (tab) {
    const details = page.getByRole("tab", { name: tab });
    if (!(await details.isVisible())) {
      await page.getByRole("button", { name: "Machine details" }).click();
    }
    await details.click();
  }
  return page;
}

const SMALL = { width: 1200, height: 750 };

const scenes = {
  /** The picture of the README and the home page. */
  async wall() {
    const test = await openTest([WINDOWS, UBUNTU, PHONE]);
    await answer(test);
    // As high as one row of cards needs.
    const page = await openPage(`/tests/${test.id}`, { height: 500 });
    await live(page, 3);
    await settled(page);
    await take(page, "wall");
    await closeTest(test);
  },

  async machines() {
    const test = await openTest([DEBIAN, UBUNTU, WINDOWS]);
    await answer(test);
    const page = await openPage(`/tests/${test.id}`, SMALL);
    await live(page, 3);
    await page.getByRole("button", { name: "Add system" }).click();
    await page.getByRole("menuitem", { name: "Fedora 45" }).click();
    await live(page, 4);
    await page.getByText(/^Installing .*rpm$/).waitFor();
    await take(page, "machines");
    await closeTest(test);
  },

  async debian() {
    const test = await openTest([DEBIAN]);
    const page = await machinePage(test, null, SMALL);
    await settled(page);
    await take(page, "first-test");
    const { id } = test.machines[0];
    await page.getByRole("button", { name: "Share", exact: true }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("combobox", { name: "People can" }).click();
    await page.getByRole("option", { name: "Watch and control" }).click();
    await dialog.getByText("Advanced").click();
    await dialog
      .getByLabel("Password", { exact: true })
      .fill("a long password");
    await take(page, "share");
    await page.keyboard.press("Escape");
    await page.close();
    await api.act(id, "screenshot");
    await closeTest(test);
  },

  async network() {
    const test = await openTest([DEBIAN]);
    const { id } = test.machines[0];
    // A program that looks for the router, like many do. A clean Debian has no
    // curl.
    for (const link of ["http://192.168.1.1/", "https://example.com/"]) {
      await api.act(id, "command", {
        command: `python3 -c "import urllib.request as r; r.urlopen('${link}', timeout=3)"`,
      });
    }
    const page = await machinePage(test, "Network", SMALL);
    await page.getByText("192.168.1.1").first().waitFor();
    await page.getByText("example.com").first().waitFor();
    await take(page, "network");
    await closeTest(test);
  },

  async result() {
    const test = await openTest([WINDOWS], { record: true });
    const { id } = test.machines[0];
    await api.act(id, "screenshot");
    // So the recording has something to show.
    await new Promise((resolve) => setTimeout(resolve, 15_000));
    await api.call("PUT", `/machines/${id}/mark`, {
      verdict: "problem",
      comment: "Windows asks about the firewall the first time it opens",
    });
    await until(
      "what the installer changed",
      async () => {
        const kept = await api.call("GET", `/tests/${test.id}/artifacts`);
        return kept.items.some(({ kind }) => kind === "changes");
      },
      300,
    );
    await closeTest(test);
    const page = await openPage(`/tests/${test.id}/${id}`, SMALL);
    await page.waitForTimeout(3000);
    await page.getByRole("button", { name: /^App is open/ }).click();
    await page.locator("video").evaluate((video) => video.play());
    await page.waitForTimeout(6000);
    await page.locator("video").evaluate((video) => video.pause());
    await take(page, "result");
    await page.getByRole("tab", { name: "Changes" }).click();
    await page.getByRole("button", { name: /^Programs/ }).waitFor();
    await take(page, "changes");
  },

  async follow() {
    const { app } = await findBuild();
    const page = await openPage(`/apps/${app.id}`, {
      width: 1200,
      height: 900,
    });
    await page.getByRole("button", { name: "Follow releases" }).click();
    await page.getByLabel("Repo link").fill(values.app.split("/releases")[0]);
    await page.getByRole("switch", { name: "Open a test" }).click();
    await page.getByRole("checkbox", { name: "Debian 13" }).click();
    await page.getByRole("checkbox", { name: "Windows 11" }).click();
    await take(page, "follow");
  },

  async hosts() {
    const page = await openPage("/systems", { width: 1360, height: 960 });
    await page.getByRole("listitem").first().waitFor();
    await take(page, "hosts");
    await page.setViewportSize(SMALL);
    await page.goto(`${values.url}/systems/add-host`);
    await page.getByLabel("Name").fill("Office server");
    await page
      .getByLabel("Address of this server")
      .fill("https://freshboot.example.com");
    await page.getByRole("button", { name: "Create the command" }).click();
    await page.getByText(/^docker run -d/).waitFor();
    await take(page, "add-host");
  },

  /** Only right on a server without a system. */
  async welcome() {
    const page = await openPage("/welcome", { width: 1200, height: 820 });
    await page.getByRole("button", { name: "Build" }).first().waitFor();
    await take(page, "welcome");
  },
};

const names = positionals.length ? positionals : Object.keys(scenes);
try {
  const { items: news } = await api.call("GET", "/notices");
  for (const { id } of news) await api.call("DELETE", `/notices/${id}`);
  for (const name of names) await scenes[name]();
} finally {
  await browser.close();
}
