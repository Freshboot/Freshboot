// The built app on a throwaway server with the fake host, and every screen of
// it, for the accessibility and border checks. A new screen goes in here.

import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { codeAt, stepAt } from "../../src/backend/auth/totp.ts";
import { startServer } from "../../src/backend/server.ts";

const root = path.resolve(import.meta.dirname, "../..");
const PASSWORD = "correct horse battery staple";

/** One more fake host, which joins with a code like any other. */
async function joinHost(server, url, name, dataDir) {
  const connected = once(server.services.hosts.news, "settled");
  const host = spawn(
    path.join(root, "go/bin/freshboot-host"),
    ["--fake", "--allow-http", `--server=${url}`, `--data=${dataDir}`],
    {
      stdio: "ignore",
      env: {
        ...process.env,
        FRESHBOOT_JOIN_CODE: server.services.joins.create(name, url).code,
      },
    },
  );
  const ended = once(host, "exit");
  await connected;
  return async () => {
    host.kill();
    await ended;
  };
}

/** A server that runs no machines itself. */
async function startServerOnly() {
  const dataDir = fs.mkdtempSync(
    path.join(os.tmpdir(), "freshboot-check-data-"),
  );
  const server = await startServer({
    port: 0,
    bind: "127.0.0.1",
    dataDir,
    trustProxy: [],
    dev: true,
    builtinHost: false,
    image: "ghcr.io/freshboot/freshboot:0.1.0",
  });
  const url = `http://127.0.0.1:${server.port}`;
  const stop = async () => {
    await server.close();
    fs.rmSync(dataDir, { recursive: true });
  };
  return { url, stop };
}

async function startApp(dev, hostArgs = []) {
  const dataDir = fs.mkdtempSync(
    path.join(os.tmpdir(), "freshboot-check-data-"),
  );
  const server = await startServer({
    port: 0,
    bind: "127.0.0.1",
    dataDir,
    trustProxy: [],
    dev,
    builtinHost: true,
    image: "ghcr.io/freshboot/freshboot:0.1.0",
  });
  const url = `http://127.0.0.1:${server.port}`;
  const connected = once(server.services.hosts.news, "settled");
  const host = spawn(
    path.join(root, "go/bin/freshboot-host"),
    [
      "--fake",
      ...hostArgs,
      `--server=${url}`,
      `--token-file=${path.join(dataDir, "keys/host-token")}`,
    ],
    { stdio: "ignore" },
  );
  const ended = once(host, "exit");
  const others = [];
  const stop = async () => {
    host.kill();
    await ended;
    for (const end of others) await end();
    await server.close();
    fs.rmSync(dataDir, { recursive: true });
  };
  await Promise.race([
    connected,
    ended.then(() => {
      throw new Error("the fake host stopped, run npm run build:go first");
    }),
  ]);
  const addHost = async (name) => {
    const data = path.join(dataDir, `host-${others.length}`);
    others.push(await joinHost(server, url, name, data));
  };
  return { url, stop, addHost };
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
async function addBuild(context, url, names, input = {}) {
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
  return api("POST", "/builds", { uploads, ...input });
}

/** A test that ran until its app opened and is closed again, so it is a result. */
async function finishedTest(api, name, build, system, command) {
  const made = await api("POST", "/tests", {
    name,
    build,
    systems: [{ system }],
  });
  const until = async (done) => {
    for (let tries = 0; ; tries++) {
      if (tries > 200) throw new Error(`the test ${name} did not finish`);
      const test = await api("GET", `/tests/${made.id}`);
      if (done(test)) return test;
      await new Promise((next) => setTimeout(next, 100));
    }
  };
  await until(({ machines }) => machines[0].state.state === "opened");
  if (command) {
    const { machines } = await api("GET", `/tests/${made.id}`);
    await api("POST", `/machines/${machines[0].id}/command?wait=60`, {
      command,
    });
  }
  await api("POST", `/tests/${made.id}/close`);
  const test = await until(({ state }) => state === "finished");
  return { id: made.id, machine: test.machines[0].id };
}

/**
 * A test on a slow line whose app made connections, on a server where private
 * addresses are allowed for everyone and for one app. It needs a server with
 * room, or its machines would wait in line.
 */
async function networkTest(context, url) {
  const api = (method, route, data) => call(context, url, method, route, data);
  const { items } = await api("GET", "/systems");
  const systems = ["linux", "windows"].map(
    (family) => items.find((system) => system.family === family).id,
  );
  const web = await api("POST", "/builds", {
    link: "https://app.example",
    as: "web",
  });
  await api("PATCH", "/settings", {
    "network.allow": [
      { address: "192.168.1.10", ports: [443] },
      { address: "10.0.0.0/24", ports: [], app: web.app.id },
    ],
  });
  const { id } = await api("POST", "/tests", {
    name: "Slow line",
    build: web.id,
    systems: systems.map((system) => ({ system })),
    record: false,
    network: { mode: "internet", conditions: {} },
  });
  let machines;
  for (let tries = 0; ; tries++) {
    if (tries > 200) throw new Error("the slow line test did not open");
    ({ machines } = await api("GET", `/tests/${id}`));
    if (machines.every(({ state }) => state.state === "opened")) break;
    await new Promise((next) => setTimeout(next, 100));
  }
  const [{ id: machine }] = machines;
  await api("POST", `/machines/${machine}/command?wait=60`, {
    command: "connect 30",
  });
  await api("PUT", `/machines/${machine}/network`, {
    mode: "internet",
    conditions: { delayMs: 400, lossPercent: 1, downKbps: 400, upKbps: 400 },
  });
  return { id, machine };
}

/** The network controls and lists. */
function networkViews(url, { id, machine }) {
  const view = (screen, more) => ({
    screen,
    url,
    ready: "main h1",
    ...more,
  });
  const open = async (page) => {
    await page.goto(`${url}/tests/${id}/${machine}`);
  };
  const tab = async (page, name) => {
    await open(page);
    await page.getByRole("button", { name: "Machine details" }).click();
    await page.getByRole("tab", { name: "Network" }).click();
    await page.getByRole("tab", { name, exact: true }).click();
    await page.getByRole("list", { name: "Network" }).waitFor();
  };
  const menu = async (page) => {
    await open(page);
    await page.getByRole("button", { name: "Network of this machine" }).click();
    await page.getByRole("menu").waitFor();
  };
  return [
    view("network-wall", { url: `${url}/tests/${id}` }),
    view("network-settings", { url: `${url}/settings/network` }),
    view("network-sites", { prepare: (page) => tab(page, "Sites") }),
    view("network-all", { prepare: (page) => tab(page, "All") }),
    view("network-menu", { prepare: menu }),
    view("network-own", {
      async prepare(page) {
        await menu(page);
        await page.getByRole("menuitem", { name: "Own values..." }).click();
        await page.getByRole("dialog").waitFor();
      },
    }),
  ];
}

/** Something to show: apps, an open test, a closed one, an invite and a key. */
async function seed(context, url) {
  const api = (method, route, data) => call(context, url, method, route, data);
  const { items } = await api("GET", "/systems");
  const systems = items.slice(0, 2).map(({ id }) => ({ system: id }));
  // Only the finished ones record: two dozen recordings at once slow the check.
  const record = false;
  const open = await api("POST", "/tests", {
    name: "Release check",
    systems,
    record,
  });
  const closed = await api("POST", "/tests", {
    name: "Yesterday",
    systems: systems.slice(0, 1),
    record,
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
  await addBuild(context, url, ["hello.deb"], {
    app: build.app.id,
    version: "pr128-a1b2c3d",
    ci: {
      repo: "someone/hello",
      pullRequest: 128,
      branch: "fix-the-crash-when-saving-a-note",
      commit: "a1b2c3d4e5f6a7b8c9d0a1b2c3d4e5f6a7b8c9d0",
      author: "someone",
      url: "https://github.com/someone/hello/pull/128",
    },
  });
  const web = await api("POST", "/builds", {
    link: "https://app.example",
    as: "web",
  });
  await api("PATCH", "/settings", {
    "machines.perPerson": 100,
    "machines.total": 100,
  });
  const openTest = async (name, ids, more) => {
    const made = await api("POST", "/tests", {
      name,
      systems: ids.map((system) => ({ system })),
      record,
      ...more,
    });
    return made.id;
  };
  const [windows, debian, android] = ["windows", "linux", "android"].map(
    (family) => items.find((system) => system.family === family).id,
  );
  const first = await finishedTest(api, "First try", web.id, debian);
  const second = await finishedTest(
    api,
    "Second try",
    web.id,
    debian,
    "connect 12",
  );
  const mark = { verdict: "problem", comment: "The window stayed white" };
  await api("PUT", `/tests/${first.id}/mark`, mark);
  await api("PUT", `/machines/${first.machine}/mark`, mark);
  await api("POST", `/machines/${first.machine}/notes`, {
    text: "Only on the first try",
  });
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
  let opened;
  for (let tries = 0; !failed || !opened; tries++) {
    if (tries > 100) throw new Error("no machine failed");
    await new Promise((done) => setTimeout(done, 100));
    const { machines } = await api("GET", `/tests/${problems}`);
    if (machines[2].state.state !== "no_window") continue;
    failed = machines.find(({ state }) => state.state === "failed")?.id;
    opened = machines.find(({ state }) => state.state === "opened")?.id;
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
    opened,
    first,
    second,
  };
}

/** The screens of building a system, on a host where nothing is built yet. */
function buildViews(context, url) {
  const api = (method, route, data) => call(context, url, method, route, data);
  const here = async (id) => (await api("GET", `/systems/${id}`)).hosts[0];
  const until = async (id, done) => {
    for (let tries = 0; !done(await here(id)); tries++) {
      if (tries > 400) throw new Error(`the build of ${id} did not get there`);
      await new Promise((next) => setTimeout(next, 100));
    }
  };
  const build = (id) => api("POST", `/hosts/builtin/systems/${id}/build`, {});
  const view = (screen, route, more) => ({
    screen,
    url: `${url}${route}`,
    ready: "main h1",
    ...more,
  });
  return [
    view("first-run", "/welcome"),
    view("system-not-built", "/systems/windows-11"),
    view("build-dialog", "", {
      async prepare(page) {
        await page.goto(`${url}/tests/new`);
        await page.getByRole("button", { name: "Build Windows 11" }).click();
        await page.getByRole("dialog").getByRole("checkbox").waitFor();
      },
    }),
    view("build-dialog-iso", "", {
      async prepare(page) {
        await page.goto(`${url}/tests/new`);
        await page.getByRole("button", { name: "Build Windows 11" }).click();
        await page
          .getByRole("combobox", { name: "Where Windows comes from" })
          .click();
        await page.getByRole("option", { name: "My own ISO" }).click();
        await page.getByRole("button", { name: "Upload an ISO" }).waitFor();
      },
    }),
    view("system-failed", "", {
      async prepare(page) {
        // The first build of Fedora fails on such a host.
        const now = await here("fedora-45");
        if (!now.error && !now.build) await build("fedora-45");
        await until("fedora-45", (host) => host.error);
        await page.goto(`${url}/systems/fedora-45`);
        await page.getByRole("button", { name: "Try again" }).waitFor();
      },
    }),
    view("system-building", "", {
      async prepare(page) {
        const now = await here("ubuntu-26.04");
        if (now.state === "ready" && !now.build) {
          await api("DELETE", "/hosts/builtin/systems/ubuntu-26.04");
        }
        if (!now.build) await build("ubuntu-26.04");
        await until("ubuntu-26.04", (host) => host.build?.screen);
        await page.goto(`${url}/systems/ubuntu-26.04`);
        await page.locator("[data-phase=live]").waitFor();
      },
    }),
  ];
}

/** Links to share: each opens in a browser where nobody is signed in. */
async function seedLinks(context, url) {
  const api = (method, route, data) => call(context, url, method, route, data);
  const { items } = await api("GET", "/systems");
  const [windows, debian, android] = ["windows", "linux", "android"].map(
    (family) => items.find((system) => system.family === family).id,
  );
  await api("PATCH", "/settings", { "sharing.freshForAnyone": true });
  const web = await api("POST", "/builds", {
    link: "https://app.example",
    as: "web",
  });
  const open = async (name, systems) =>
    api("POST", "/tests", {
      name,
      systems: systems.map((system) => ({ system })),
    });
  const wall = await open("Release check", [windows, debian, android]);
  const one = await open("One machine", [debian]);
  const old = await finishedTest(api, "First try", web.id, debian);
  const link = async (terms) => {
    const made = await api("POST", "/shares", terms);
    return new URL(made.link, url).href;
  };
  const shows = ["screenshots", "video", "logs", "changes", "sites"];
  const fresh = { kind: "fresh", build: web.id, anyone: true };
  return {
    test: `/tests/${one.id}`,
    app: `/apps/${web.app.id}`,
    wall: await link({ kind: "live", test: wall.id }),
    machine: await link({ kind: "live", test: one.id, control: true }),
    result: await link({ kind: "result", test: old.id, shows }),
    offer: await link({ ...fresh, systems: [windows, debian] }),
    password: await link({ kind: "live", test: one.id, password: PASSWORD }),
    account: await link({ ...fresh, anyone: false, systems: [debian] }),
  };
}

/** A provider, a role that needs codes, and two people who sign in with them. */
async function seedPeople(browser, account, url) {
  const admin = (method, route, data) =>
    call(account, url, method, route, data);
  await admin("PUT", "/sso/providers/company", {
    name: "Company login",
    issuer: "https://login.example.com/realms/main",
    clientId: "freshboot",
    clientSecret: "not a real one",
    createAccounts: true,
    emailDomains: ["example.com"],
    roleGroups: { admin: ["admins"], member: ["testers"], viewer: [] },
  });
  const join = async (username, role) => {
    const { link } = await admin("POST", "/invites", { role });
    const context = await browser.newContext();
    const api = (method, route, data) =>
      call(context, url, method, route, data);
    await api("POST", "/auth/invite", {
      token: new URL(link, url).hash.slice(1),
      username,
      password: PASSWORD,
    });
    return { api, close: () => context.close() };
  };
  const mia = await join("mia", "member");
  await mia.api("POST", "/keys", { name: "from mia", role: "member" });
  const build = { link: "https://other.example", as: "web" };
  await mia.api("POST", "/builds", build);
  await mia.close();
  const vera = await join("vera", "viewer");
  const { secret, ticket } = await vera.api("POST", "/me/second-step/begin", {
    password: PASSWORD,
  });
  const code = codeAt(secret, stepAt(Date.now()));
  await vera.api("POST", "/me/second-step/turn-on", { ticket, code });
  await vera.close();
  await admin("PATCH", "/settings", { "auth.codeRoles": ["member"] });
  const { items } = await admin("GET", "/users");
  return items.find(({ username }) => username === "mia").id;
}

/**
 * Starts the servers and gives every screen. A view is { screen, url, ready },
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
    const unbuilt = await startApp(true, ["--fake-empty"]);
    stops.push(unbuilt.stop);
    const serverOnly = await startServerOnly();
    stops.push(serverOnly.stop);
    const several = await startApp(true);
    stops.push(several.stop);
    await several.addHost("Second");
    const builder = await browser.newContext();
    stops.push(() => builder.close());

    const seeded = await browser.newContext();
    const ids = await seed(seeded, own.url);
    await seeded.close();
    const slow = await browser.newContext();
    const network = await networkTest(slow, several.url);
    await slow.close();

    const account = await browser.newContext();
    await call(account, fresh.url, "POST", "/auth/setup", {
      username: "alex",
      password: PASSWORD,
    });
    const { link } = await call(account, fresh.url, "POST", "/invites", {
      role: "member",
    });
    const storageState = await account.storageState();
    const links = await seedLinks(account, fresh.url);
    const mia = await seedPeople(browser, account, fresh.url);
    await account.close();

    const signedIn = (screen, route, more) => ({
      screen,
      url: `${own.url}${route}`,
      ready: "main h1",
      ...more,
    });
    const signedOut = (screen, url) => ({ screen, url, ready: "h1" });
    const shared = (screen, url) => ({ screen, url, ready: "main h1" });
    const asAlex = (screen, route, more) => ({
      screen,
      url: `${fresh.url}${route}`,
      ready: "main h1",
      storageState,
      ...more,
    });
    const shareDialog = async (page, route) => {
      await page.goto(`${fresh.url}${route}`);
      await page.getByRole("button", { name: "Share", exact: true }).click();
      await page.getByRole("button", { name: "Copy link" }).waitFor();
    };
    /** The step after the password. */
    const secondStep = async (page, context, username) => {
      await call(context, fresh.url, "POST", "/auth/sign-in", {
        username,
        password: PASSWORD,
      });
      await page.goto(fresh.url);
      await page.getByLabel("Code", { exact: true }).waitFor();
    };
    const test = `/tests/${ids.test}`;
    const screenshots = async (page) => {
      await page.goto(`${own.url}/tests/${ids.first.id}`);
      await page.getByRole("tab", { name: "Screenshots" }).click();
    };
    const result = (page) =>
      page.goto(`${own.url}/tests/${ids.first.id}/${ids.first.machine}`);

    const views = [
      signedOut("first-account", empty.url),
      signedOut("sign-in", fresh.url),
      signedOut("sign-in-problem", `${fresh.url}/?sso=email_taken`),
      {
        ...signedOut("sign-in-code"),
        prepare: (page, context) => secondStep(page, context, "vera"),
      },
      {
        ...signedOut("sign-in-set-up-codes"),
        prepare: (page, context) => secondStep(page, context, "mia"),
      },
      {
        ...signedOut("sign-in-backup-codes"),
        async prepare(page, context) {
          await secondStep(page, context, "mia");
          // Only made up, or the next look at it would find codes turned on.
          const codes = Array.from({ length: 10 }, () => "abcd-efgh-2345");
          await page.route("**/second-step/turn-on", (route) =>
            route.fulfill({ json: { codes } }),
          );
          await page.getByLabel("Code", { exact: true }).fill("123456");
          await page.getByRole("button", { name: "Turn on" }).click();
          await page.getByRole("button", { name: "I saved them" }).waitFor();
        },
      },
      signedOut("downloads", `${fresh.url}/downloads`),
      asAlex("approve-code", "/approve"),
      asAlex("approve", "", {
        async prepare(page, context) {
          const { code } = await call(
            context,
            fresh.url,
            "POST",
            "/auth/tool-logins",
            { computer: "build-server" },
          );
          await page.goto(`${fresh.url}/approve?code=${code}`);
          await page.getByRole("button", { name: "Approve" }).waitFor();
        },
      }),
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
      ...["Activity", "Files", "Logs", "App", "Notes", "About"].map((tab) =>
        signedIn(`machine-${tab.toLowerCase()}`, "", {
          async prepare(page) {
            await page.goto(`${own.url}/tests/${ids.problems}/${ids.failed}`);
            await page.getByRole("button", { name: "Machine details" }).click();
            await page.getByRole("tab", { name: tab }).click();
          },
        }),
      ),
      signedIn("machine-installed", "", {
        async prepare(page) {
          await page.goto(`${own.url}/tests/${ids.problems}/${ids.opened}`);
          await page.getByRole("button", { name: "Machine details" }).click();
          await page.getByRole("tab", { name: "App", exact: true }).click();
          await page.getByRole("button", { name: /^Uninstall/ }).waitFor();
        },
      }),
      signedIn("machine-changes", "", {
        async prepare(page) {
          await page.goto(`${own.url}/tests/${ids.problems}/${ids.opened}`);
          await page.getByRole("button", { name: "Machine details" }).click();
          await page.getByRole("tab", { name: "Changes" }).click();
          await page.getByRole("list", { name: "What changed" }).waitFor();
        },
      }),
      ...networkViews(several.url, network),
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
      signedIn("app-pull-request", `/apps/${ids.app}`, {
        async prepare(page) {
          await page.goto(`${own.url}/apps/${ids.app}`);
          await page.getByRole("button", { name: /^#128/ }).click();
          await page.getByRole("link", { name: "#128" }).waitFor();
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
      signedIn("compare", `/results/${ids.first.id}/${ids.second.id}`),
      signedIn("result", `/tests/${ids.first.id}`),
      signedIn("result-screenshots", "", {
        prepare: (page) => screenshots(page),
      }),
      signedIn("result-screenshot", "", {
        async prepare(page) {
          await screenshots(page);
          await page.locator("[data-slot=screenshots] img").first().click();
          await page.getByRole("button", { name: "Draw on a copy" }).waitFor();
        },
      }),
      signedIn("result-editor", "", {
        async prepare(page) {
          await screenshots(page);
          await page.locator("[data-slot=screenshots] img").first().click();
          await page.getByRole("button", { name: "Draw on a copy" }).click();
          await page.getByRole("button", { name: "Save copy" }).waitFor();
        },
      }),
      ...["Video", "Screenshots", "Logs"].map((tab) =>
        signedIn(`result-${tab.toLowerCase()}`, "", {
          async prepare(page) {
            await result(page);
            await page.getByRole("tab", { name: tab }).click();
          },
        }),
      ),
      ...["Activity", "Network", "Notes", "About"].map((tab) =>
        signedIn(`result-details-${tab.toLowerCase()}`, "", {
          async prepare(page) {
            await result(page);
            await page.getByRole("button", { name: "Machine details" }).click();
            await page.getByRole("tab", { name: tab }).click();
          },
        }),
      ),
      signedIn("mark", "", {
        async prepare(page) {
          await result(page);
          await page
            .getByRole("button", { name: /mark of/i })
            .first()
            .click();
          await page.getByRole("dialog").waitFor();
        },
      }),
      shared("shared-wall", links.wall),
      shared("shared-machine", links.machine),
      shared("shared-result", links.result),
      shared("shared-offer", links.offer),
      signedOut("shared-password", links.password),
      signedOut("shared-account", links.account),
      signedOut("shared-ended", `${fresh.url}/s#nothing`),
      asAlex("share-test", "", {
        prepare: (page) => shareDialog(page, links.test),
      }),
      asAlex("share-build", "", {
        async prepare(page) {
          await page.goto(`${fresh.url}${links.app}`);
          const row = page.getByRole("button", { name: /^Build 1/ });
          if (page.viewportSize().width < 768) await row.first().click();
          await page
            .getByRole("button", { name: "Share", exact: true })
            .click();
          await page.getByText("Advanced", { exact: true }).click();
        },
      }),
      asAlex("share-link", "", {
        async prepare(page) {
          await shareDialog(page, links.test);
          await page.getByRole("button", { name: "Copy link" }).click();
          await page.getByRole("img", { name: /QR code/ }).waitFor();
        },
      }),
      asAlex("share-end", "", {
        async prepare(page) {
          await shareDialog(page, links.test);
          await page
            .getByRole("button", { name: /^End link/ })
            .first()
            .click();
          await page.getByRole("alertdialog").waitFor();
        },
      }),
      asAlex("settings-links", "/settings/links"),
      signedIn("systems", "/systems"),
      signedIn("system", "/systems/debian-13"),
      ...buildViews(builder, unbuilt.url),
      {
        screen: "first-run-no-host",
        url: `${serverOnly.url}/welcome`,
        ready: "main h1",
      },
      {
        screen: "hosts",
        url: `${several.url}/systems`,
        ready: "main h1",
      },
      signedIn("add-host", "/systems/add-host"),
      signedIn("add-host-command", "", {
        async prepare(page) {
          await page.goto(`${serverOnly.url}/systems/add-host`);
          await page.getByLabel("Name").fill("Second");
          await page
            .getByRole("button", { name: "Create the command" })
            .click();
          await page.getByText("Use Docker Compose instead").click();
        },
      }),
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
      signedIn("settings-agents", "/settings/agents"),
      signedIn("settings-look", "/settings/look"),
      signedIn("settings-people", "/settings/people"),
      signedIn("settings-limits", "/settings/limits"),
      signedIn("settings-network", "/settings/network"),
      signedIn("settings-server", "/settings/server"),
      signedIn("settings-audit", "/settings/audit"),
      asAlex("settings-password", "/settings/password"),
      asAlex("settings-confirm", "/settings/password", {
        async prepare(page) {
          await page.goto(`${fresh.url}/settings/password`);
          await page.getByRole("button", { name: "Set up codes" }).click();
          await page.getByRole("button", { name: "Next" }).waitFor();
        },
      }),
      asAlex("settings-sessions", "/settings/sessions"),
      asAlex("settings-sign-in", "/settings/sign-in"),
      asAlex("settings-provider", "/settings/sign-in/company"),
      asAlex("settings-provider-test", "", {
        async prepare(page) {
          await page.goto(`${fresh.url}/settings/sign-in/company`);
          const test = page.getByRole("button", { name: "Test", exact: true });
          await page.getByLabel("Issuer").fill("http://127.0.0.1:9");
          // The saved one never goes to another address.
          await page.getByLabel("Client secret").fill("not a real one");
          await test.click();
          await page
            .locator("[data-slot=section-card]", { hasText: "Test result" })
            .waitFor();
        },
      }),
      asAlex("settings-person", `/settings/people/${mia}`),
      asAlex("settings-person-delete", "", {
        async prepare(page) {
          await page.goto(`${fresh.url}/settings/people/${mia}`);
          await page
            .getByRole("button", { name: "What to do with mia" })
            .click();
          await page.getByRole("menuitem", { name: "Delete" }).click();
          await page.getByRole("dialog").getByText("1 app").waitFor();
        },
      }),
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
