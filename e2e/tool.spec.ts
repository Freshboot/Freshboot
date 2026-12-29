// Every command of the command line tool against the server with the fake host.
// CI also runs this file on macOS and Windows.
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, test, type Stack } from "./lib/stack.ts";

test.use({ dev: false });

const PASSWORD = "correct horse battery staple";
const deb = path.resolve(
  import.meta.dirname,
  "../src/backend/tests/apps/fixtures/files/hello.deb",
);

const root = path.resolve(import.meta.dirname, "..");
const program = path.join(
  root,
  "go/bin",
  process.platform === "win32" ? "freshboot.exe" : "freshboot",
);
test.beforeAll(() => {
  const build = path.join(root, "scripts/build-go.mjs");
  execFileSync(process.execPath, [build, "freshboot"], { stdio: "inherit" });
});

const folders: string[] = [];
test.afterEach(() => {
  for (const folder of folders.splice(0)) {
    fs.rmSync(folder, { recursive: true });
  }
});

/** A folder with a space in its name, and the tool with settings of its own. */
function toolIn(stack: Stack) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "freshboot tool "));
  folders.push(folder);
  const inherited = Object.fromEntries(
    Object.entries(process.env).filter(
      ([name]) => !name.startsWith("FRESHBOOT_") && name !== "CI",
    ),
  );
  const env: NodeJS.ProcessEnv = {
    ...inherited,
    FRESHBOOT_CONFIG: path.join(folder, "config.json"),
  };
  const start = (args: string[], more: NodeJS.ProcessEnv = {}) => {
    const child = spawn(program, args, {
      cwd: folder,
      env: { ...env, ...more },
    });
    const said = { out: "", err: "" };
    child.stdout.on("data", (data) => (said.out += data));
    child.stderr.on("data", (data) => (said.err += data));
    const ended = once(child, "close").then(([code]) => ({
      code: code as number | null,
      ...said,
    }));
    return { child, said, ended };
  };
  return {
    folder,
    url: stack.url,
    start,
    run(args: string[], input?: string) {
      const running = start(args);
      running.child.stdin.end(input);
      return running.ended;
    },
    /** Must end well, and gives what it printed. */
    async must(args: string[], input?: string) {
      const result = await this.run(args, input);
      expect(result.code, `${args.join(" ")}\n${result.err}`).toBe(0);
      return result.out;
    },
    async json<T>(args: string[]): Promise<T> {
      return JSON.parse(await this.must([...args, "--json"])) as T;
    },
    /** A copy of the test package under a name the fake host reads. */
    package(name: string) {
      const to = path.join(folder, name);
      fs.copyFileSync(deb, to);
      return to;
    },
  };
}

/** The first account, and a key of it. */
async function account(stack: Stack) {
  const answer = await fetch(`${stack.url}/api/v1/auth/setup`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: stack.url },
    body: JSON.stringify({ username: "alex", password: PASSWORD }),
  });
  const Cookie = answer.headers.get("set-cookie")?.split(";")[0] ?? "";
  const made = await fetch(`${stack.url}/api/v1/keys`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: stack.url, Cookie },
    body: JSON.stringify({ name: "test", role: "admin" }),
  });
  return { Cookie, key: ((await made.json()) as { secret: string }).secret };
}

interface Result {
  url: string;
  outcome: string;
  machines: { id: string; outcome: string; message: string | null }[];
  test: { id: string };
}

test("signs in by approving a code in the browser", async ({ page, stack }) => {
  await account(stack);
  const tool = toolIn(stack);
  const approve = async (button: "Approve" | "Turn down") => {
    const login = tool.start(["login", stack.url, "--no-browser"]);
    await expect.poll(() => login.said.err).toContain("/approve?code=");
    const address =
      /(http\S+approve\?code=\S+)/.exec(login.said.err)?.[1] ?? "";
    await page.goto(address);
    await page.getByRole("button", { name: button }).click();
    return login.ended;
  };
  await page.goto(stack.url);
  await page.getByLabel("User name").fill("alex");
  await page.getByLabel("Password", { exact: true }).fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.getByRole("navigation").first()).toBeVisible();

  const denied = await approve("Turn down");
  expect(denied.code).toBe(1);
  expect(denied.err).toContain("turned down");
  expect(fs.existsSync(path.join(tool.folder, "config.json"))).toBe(false);

  const approved = await approve("Approve");
  expect(approved.code, approved.err).toBe(0);
  expect(approved.out).toContain("as alex (member)");
  if (process.platform !== "win32") {
    const { mode } = fs.statSync(path.join(tool.folder, "config.json"));
    expect(mode & 0o777).toBe(0o600);
  }
  expect(await tool.must(["status"])).toContain("alex (member)");

  await tool.must(["logout"]);
  const after = await tool.run(["systems"]);
  expect(after.code).toBe(1);
  expect(after.err).toContain("freshboot login");
});

test("ends with a code that says how the app did", async ({ stack }) => {
  test.slow();
  const { key } = await account(stack);
  const tool = toolIn(stack);
  await tool.must(["login", stack.url, "--with-key"], `${key}\n`);

  const open = async (file: string, ...more: string[]) => {
    const result = await tool.run([
      "test",
      tool.package(file),
      "--on",
      "debian-13",
      "--close",
      "--json",
      ...more,
    ]);
    return { ...result, ...(JSON.parse(result.out) as Result) };
  };
  const opened = await open("hello app.deb", "--junit", "results.xml");
  expect([opened.code, opened.outcome], opened.err).toEqual([0, "opened"]);
  const junit = () =>
    fs.readFileSync(path.join(tool.folder, "results.xml"), "utf8");
  expect(junit()).toContain('tests="1" failures="0" errors="0"');

  const failed = await open("fail-install.deb", "--junit", "results.xml");
  expect([failed.code, failed.outcome]).toEqual([3, "install_failed"]);
  expect(junit()).toContain('<failure type="install_failed"');

  const crashed = await open("fail-launch.deb");
  expect([crashed.code, crashed.outcome]).toEqual([4, "crashed"]);
  const unseen = await open("no-window.deb");
  expect([unseen.code, unseen.outcome]).toEqual([7, "not_opened"]);
  const late = await open("slow.deb", "--timeout", "1s");
  expect([late.code, late.outcome]).toEqual([5, "timed_out"]);

  // --close leaves nothing open.
  expect(await tool.json<unknown[]>(["ls"])).toEqual([]);
  expect((await tool.json<unknown[]>(["ls", "--all"])).length).toBe(5);

  const nothing = await tool.run(["test", "nothing", "--on", "debian-13"]);
  expect([nothing.code, nothing.err]).toEqual([
    1,
    expect.stringContaining('no file and no app called "nothing"'),
  ]);
  const wrong = await tool.run(["test", "--on"]);
  expect(wrong.code).toBe(2);
});

test("uses machines", async ({ stack }) => {
  test.slow();
  const { key } = await account(stack);
  const tool = toolIn(stack);
  await tool.must(["login", stack.url, "--with-key"], `${key}\n`);

  expect(await tool.must(["systems"])).toContain("debian-13");
  expect(await tool.must(["hosts"])).toContain("connected");
  const pushed = await tool.json<{ id: string }>([
    "push",
    tool.package("hello.deb"),
    "--app",
    "Hello there",
    "--version",
    "2.0",
  ]);
  expect(await tool.must(["apps"])).toContain("Hello there");

  // By the name of the app, and a second machine without one.
  const open = (...args: string[]) =>
    tool.json<Result>(["test", ...args, "--wait"]);
  const made = await open("hello there", "--on", "debian-13");
  const empty = await open("--on", "windows-11");
  expect([made.outcome, empty.outcome]).toEqual(["opened", "ready"]);
  const linux = made.machines[0]?.id ?? "";
  const windows = empty.machines[0]?.id ?? "";
  expect(await tool.must(["ls"])).toContain(linux);
  expect(await tool.must(["open", linux])).toBe(
    `${stack.url}/tests/${made.test.id}\n`,
  );

  // The exit code and the output of the command, also with words to quote.
  const said = await tool.run(["run", linux, "--", "echo hello  there"]);
  expect([said.code, said.out]).toEqual([0, "hello  there\n"]);
  expect((await tool.run(["run", linux, "--", "exit 42"])).code).toBe(42);
  const quoted = await tool.must(["run", linux, "--", "echo", "it's a b"]);
  expect(quoted).toBe("'it'\\''s a b'\n");
  const caret = await tool.must(["run", windows, "--", "echo", "a&b"]);
  expect(caret).toBe('^"a^&b^"\n');
  expect((await tool.run(["run", "m_none", "--", "true"])).code).toBe(125);

  await tool.must(["type", linux, "hello", "there", "--enter"]);
  await tool.must(["click", linux, "10", "20", "--double"]);
  await tool.must(["shot", linux, "screen.png"]);
  const picture = fs.readFileSync(path.join(tool.folder, "screen.png"));
  expect(picture.subarray(1, 4).toString()).toBe("PNG");

  fs.writeFileSync(path.join(tool.folder, "my notes.txt"), "hi");
  const at = (
    await tool.must(["cp", "my notes.txt", `${linux}:desktop`])
  ).trim();
  expect(at).toContain("my notes.txt");
  fs.mkdirSync(path.join(tool.folder, "back"));
  await tool.must(["cp", `${linux}:${at}`, "back"]);
  expect(fs.readdirSync(path.join(tool.folder, "back"))).toEqual([
    "my notes.txt",
  ]);

  expect(await tool.must(["logs", linux])).toContain("Installed");
  expect(await tool.must(["changes", linux])).toContain("added");
  expect(await tool.must(["net", linux])).toContain("SITE");
  expect(await tool.must(["net", linux, "--connections"])).toContain("ADDRESS");
  await tool.must(["net", linux, "--off"]);

  const link = await tool.must(["share", made.test.id]);
  expect(link).toContain(`${stack.url}/s`);
  const result = await tool.must(["share", linux, "--result", "--hours", "1"]);
  expect(result).toContain(`${stack.url}/s`);
  const fresh = await tool.must(["share", pushed.id, "--on", "debian-13"]);
  expect(fresh).toContain(`${stack.url}/s`);

  await tool.must(["results", "download", made.test.id]);
  const zip = fs.readFileSync(path.join(tool.folder, `${made.test.id}.zip`));
  expect(zip.subarray(0, 2).toString()).toBe("PK");

  await tool.must(["wipe", linux]);
  await tool.must(["close", windows]);
  await tool.must(["close", made.test.id, empty.test.id]);
  await expect.poll(async () => tool.json<unknown[]>(["ls"])).toEqual([]);
});

test("follows logs until it is stopped", async ({ stack }) => {
  test.skip(process.platform === "win32", "Windows has no Ctrl+C to send");
  const { key } = await account(stack);
  const tool = toolIn(stack);
  await tool.must(["login", stack.url, "--with-key"], `${key}\n`);
  const made = await tool.json<Result>(["test", "--on", "debian-13", "--wait"]);
  const id = made.machines[0]?.id ?? "";

  const following = tool.start(["logs", id, "-f"]);
  await expect.poll(() => following.said.out).not.toBe("");
  await tool.must(["run", id, "--", "echo something new"]);
  await expect
    .poll(() => following.said.out, { timeout: 15_000 })
    .toContain("echo something new");
  following.child.kill("SIGINT");
  expect((await following.ended).code).toBe(130);
  // What it collected to follow along is not kept.
  const files = await fetch(
    `${stack.url}/api/v1/tests/${made.test.id}/artifacts`,
    { headers: { Authorization: `Bearer ${key}` } },
  );
  const { items } = (await files.json()) as { items: { kind: string }[] };
  expect(items.filter((file) => file.kind === "log")).toEqual([]);
});

test("closes the machines on Ctrl+C where nobody can be asked", async ({
  stack,
}) => {
  test.skip(process.platform === "win32", "Windows has no Ctrl+C to send");
  const { key } = await account(stack);
  const tool = toolIn(stack);
  await tool.must(["login", stack.url, "--with-key"], `${key}\n`);

  const waiting = tool.start(
    ["test", tool.package("slow.deb"), "--on", "debian-13", "--wait"],
    { CI: "true" },
  );
  await expect.poll(() => waiting.said.out).toContain("debian-13");
  waiting.child.kill("SIGINT");
  const stopped = await waiting.ended;
  expect(stopped.code).toBe(130);
  expect(stopped.err).toContain("Closed the machines");
  await expect.poll(async () => tool.json<unknown[]>(["ls"])).toEqual([]);
});

test("stops quietly when its reader is gone", async ({ stack }) => {
  const { key } = await account(stack);
  const tool = toolIn(stack);
  await tool.must(["login", stack.url, "--with-key"], `${key}\n`);
  const listing = tool.start(["systems"]);
  listing.child.stdout.destroy();
  const { err } = await listing.ended;
  expect(err).toBe("");
});
