// The built app on a throwaway server with the fake host, and every screen of
// it, for the accessibility and border checks. A new screen goes in here.

import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { startServer } from "../../src/backend/server.ts";

const root = path.resolve(import.meta.dirname, "../..");
const PASSWORD = "correct horse battery staple";

async function startApp(dev) {
  const dataDir = fs.mkdtempSync(
    path.join(os.tmpdir(), "freshboot-check-data-"),
  );
  const server = await startServer({
    port: 0,
    bind: "127.0.0.1",
    dataDir,
    trustProxy: [],
    dev,
  });
  const url = `http://127.0.0.1:${server.port}`;
  const connected = once(server.services.hosts.news, "settled");
  const host = spawn(
    path.join(root, "go/bin/freshboot-host"),
    [
      "--fake",
      `--server=${url}`,
      `--token-file=${path.join(dataDir, "keys/host-token")}`,
    ],
    { stdio: "ignore" },
  );
  const ended = once(host, "exit");
  const stop = async () => {
    host.kill();
    await ended;
    await server.close();
    fs.rmSync(dataDir, { recursive: true });
  };
  await Promise.race([
    connected,
    ended.then(() => {
      throw new Error("the fake host stopped, run npm run build:go first");
    }),
  ]);
  return { url, stop };
}

/** One call of the API with the cookies of the context. */
async function call(context, url, method, route, data) {
  const response = await context.request.fetch(`${url}/api/v1${route}`, {
    method,
    data,
  });
  if (!response.ok()) {
    throw new Error(`${method} ${route} answered ${response.status()}`);
  }
  return response.status() === 204 ? undefined : response.json();
}

const fixtures = path.join(root, "src/backend/tests/apps/fixtures/files");

/**
 * A build of the small packages the tests of the server use. A name can be
 * [fixture, other name], since the fake host does what the name says.
 */
async function addBuild(context, url, names) {
  const api = (method, route, data) => call(context, url, method, route, data);
  const uploads = [];
  for (const one of names) {
    const [fixture, name] = Array.isArray(one) ? one : [one, one];
    const data = fs.readFileSync(path.join(fixtures, fixture));
    const { id } = await api("POST", "/app-uploads", {
      name,
      size: data.length,
    });
    const piece = await context.request.put(
      `${url}/api/v1/app-uploads/${id}?offset=0`,
      { data, headers: { "Content-Type": "application/octet-stream" } },
    );
    if (!piece.ok()) throw new Error(`upload answered ${piece.status()}`);
    uploads.push(id);
  }
  return api("POST", "/builds", { uploads });
}

/** Something to show: apps, an open test, a closed one, an invite and a key. */
async function seed(context, url) {
  const api = (method, route, data) => call(context, url, method, route, data);
  const { items } = await api("GET", "/systems");
  const systems = items.slice(0, 2).map(({ id }) => ({ system: id }));
  const open = await api("POST", "/tests", { name: "Release check", systems });
  const closed = await api("POST", "/tests", {
    name: "Yesterday",
    systems: systems.slice(0, 1),
  });
  await api("POST", `/tests/${closed.id}/close`);
  await api("POST", "/invites", { role: "member" });
  await api("POST", "/keys", { name: "build server", role: "member" });
  const build = await addBuild(context, url, [
    "hello.deb",
    "hello.rpm",
    "hello-setup.exe",
    "hello.apk",
    "hello.AppImage",
  ]);
  await api("POST", "/builds", { link: "https://app.example", as: "web" });
  await api("PATCH", "/settings", {
    "machines.perPerson": 100,
    "machines.total": 100,
  });
  const openTest = async (name, ids, more) => {
    const made = await api("POST", "/tests", {
      name,
      systems: ids.map((system) => ({ system })),
      ...more,
    });
    return made.id;
  };
  const [windows, debian, android] = ["windows", "linux", "android"].map(
    (family) => items.find((system) => system.family === family).id,
  );
  const one = await openTest("One machine", [windows]);
  const four = await openTest("Four machines", [
    windows,
    android,
    debian,
    debian,
  ]);
  const eight = await openTest("Eight machines", [
    windows,
    windows,
    debian,
    debian,
    debian,
    android,
    android,
    android,
  ]);
  const partly = await openTest("One closed", [windows, debian]);
  const { machines: both } = await api("GET", `/tests/${partly}`);
  await api("POST", `/machines/${both[0].id}/close`);
  const broken = await addBuild(context, url, [
    ["hello.deb", "hello.deb"],
    ["hello-setup.exe", "hello-fail-install.exe"],
    ["hello.apk", "hello-no-window.apk"],
  ]);
  const problems = await openTest("With problems", [windows, debian, android], {
    build: broken.id,
  });
  const test = await api("GET", `/tests/${open.id}`);
  let failed;
  for (let tries = 0; !failed; tries++) {
    if (tries > 100) throw new Error("no machine failed");
    await new Promise((done) => setTimeout(done, 100));
    const { machines } = await api("GET", `/tests/${problems}`);
    if (machines[2].state.state !== "no_window") continue;
    failed = machines.find(({ state }) => state.state === "failed")?.id;
  }
  return {
    test: test.id,
    machine: test.machines[0].id,
    app: build.app.id,
    build: build.id,
    one,
    four,
    eight,
    problems,
    partly,
    failed,
  };
}

/**
 * Starts two servers and gives every screen. A view is { screen, url, ready },
 * with `storageState` when it needs a session and `prepare(page, context)`
 * when more than an address leads there.
 */
export async function openApp(browser) {
  const stops = [];
  const stop = async () => {
    for (const end of stops.reverse()) await end();
  };
  try {
    const own = await startApp(true);
    stops.push(own.stop);
    const fresh = await startApp(false);
    stops.push(fresh.stop);
    // The second one stays without an account.
    const empty = await startApp(false);
    stops.push(empty.stop);

    const seeded = await browser.newContext();
    const ids = await seed(seeded, own.url);
    await seeded.close();

    const account = await browser.newContext();
    await call(account, fresh.url, "POST", "/auth/setup", {
      username: "alex",
      password: PASSWORD,
    });
    const { link } = await call(account, fresh.url, "POST", "/invites", {
      role: "member",
    });
    const storageState = await account.storageState();
    await account.close();

    const signedIn = (screen, route, more) => ({
      screen,
      url: `${own.url}${route}`,
      ready: "main h1",
      ...more,
    });
    const signedOut = (screen, url) => ({ screen, url, ready: "h1" });
    const test = `/tests/${ids.test}`;

    const views = [
      signedOut("first-account", empty.url),
      signedOut("sign-in", fresh.url),
      signedOut("invite", new URL(link, fresh.url).href),
      signedOut("link-not-valid", `${fresh.url}/invite#nothing`),
      {
        screen: "session-ended",
        url: fresh.url,
        ready: "h1",
        async prepare(page, context) {
          await call(context, fresh.url, "POST", "/auth/sign-in", {
            username: "alex",
            password: PASSWORD,
          });
          await page.goto(fresh.url);
          await page.waitForSelector("main h1", { state: "attached" });
          await call(context, fresh.url, "POST", "/auth/sign-out");
          await page.getByRole("heading", { name: /session ended/i }).waitFor();
        },
      },
      signedIn("tests", "/tests"),
      signedIn("test", test),
      signedIn("test-one", `/tests/${ids.one}`),
      signedIn("test-four", `/tests/${ids.four}`),
      signedIn("test-eight", `/tests/${ids.eight}`),
      signedIn("test-problems", `/tests/${ids.problems}`),
      signedIn("test-closed", `/tests/${ids.partly}`),
      signedIn("machine", `${test}/${ids.machine}`),
      ...["Activity", "Files", "Logs", "App"].map((tab) =>
        signedIn(`machine-${tab.toLowerCase()}`, "", {
          async prepare(page) {
            await page.goto(`${own.url}/tests/${ids.problems}/${ids.failed}`);
            await page.getByRole("button", { name: "Machine details" }).click();
            await page.getByRole("tab", { name: tab }).click();
          },
        }),
      ),
      signedIn("apps", "/apps"),
      signedIn("app-add", "/apps", {
        async prepare(page) {
          await page.goto(`${own.url}/apps`);
          await page.getByRole("button", { name: "Add app" }).click();
          await page.getByRole("dialog").waitFor();
        },
      }),
      signedIn("app", `/apps/${ids.app}`),
      signedIn("app-build", `/apps/${ids.app}`, {
        phoneOnly: true,
        async prepare(page) {
          await page.goto(`${own.url}/apps/${ids.app}`);
          await page
            .getByRole("button", { name: /^1\.2\.3/ })
            .first()
            .click();
        },
      }),
      signedIn("app-settings", `/apps/${ids.app}`, {
        async prepare(page) {
          await page.goto(`${own.url}/apps/${ids.app}`);
          await page
            .getByRole("button", { name: "Install and app settings" })
            .click();
          await page
            .getByRole("heading", { name: "Install settings" })
            .waitFor();
        },
      }),
      signedIn("app-follow", `/apps/${ids.app}`, {
        async prepare(page) {
          await page.goto(`${own.url}/apps/${ids.app}`);
          await page.getByRole("button", { name: "Follow releases" }).click();
          await page.getByRole("heading", { name: "Webhook" }).waitFor();
        },
      }),
      signedIn("results", "/results"),
      signedIn("systems", "/systems"),
      signedIn("new-test", "/tests/new"),
      signedIn("new-test-build", "", {
        async prepare(page) {
          await page.goto(`${own.url}/tests/new?build=${ids.build}`);
          await page.getByText("Options", { exact: true }).click();
          await page.getByRole("button", { name: /^Remove/ }).waitFor();
        },
      }),
      signedIn("missing", "/nothing-here"),
      signedIn("settings", "/settings"),
      signedIn("settings-profile", "/settings/profile"),
      signedIn("settings-keys", "/settings/keys"),
      signedIn("settings-look", "/settings/look"),
      signedIn("settings-people", "/settings/people"),
      signedIn("settings-limits", "/settings/limits"),
      signedIn("settings-network", "/settings/network"),
      signedIn("settings-server", "/settings/server"),
      signedIn("settings-audit", "/settings/audit"),
      {
        screen: "settings-password",
        url: `${fresh.url}/settings/password`,
        ready: "main h1",
        storageState,
      },
      {
        screen: "settings-sessions",
        url: `${fresh.url}/settings/sessions`,
        ready: "main h1",
        storageState,
      },
      signedIn("find", "/tests", {
        async prepare(page) {
          await page.goto(`${own.url}/tests`);
          await page.waitForSelector("main h1", { state: "attached" });
          await page.keyboard.press("Control+k");
          await page.getByRole("combobox").waitFor();
        },
      }),
      signedIn("menu", "/tests", {
        phoneOnly: true,
        async prepare(page) {
          await page.goto(`${own.url}/tests`);
          await page.getByRole("button", { name: "Menu" }).click();
          await page.getByRole("dialog").waitFor();
        },
      }),
    ];
    return { views, stop };
  } catch (error) {
    await stop();
    throw error;
  }
}

/** Opens a view in a new context and waits until it is drawn. */
export async function openView(browser, view, options) {
  const context = await browser.newContext({
    ...options,
    storageState: view.storageState,
  });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  if (view.prepare) await view.prepare(page, context);
  else await page.goto(view.url);
  await page.waitForSelector(view.ready, { state: "attached" });
  await page.waitForTimeout(500);
  return { context, page, errors };
}
