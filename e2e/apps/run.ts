// Opens real apps on real machines and checks what Freshboot says about each.
//
//   FRESHBOOT_KEY=<API key> node e2e/apps/run.ts --url http://127.0.0.1:8400 \
//     --files <folder for the downloads> --programs <folder of programs/build.sh>
//
// Options: --only <text> runs the cases with it in "system: name", --jobs <n>
// opens so many machines at once, --out <folder> keeps a screenshot and the
// result of each case. It ends with 1 when a case went wrong.
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import {
  CHUNK_BYTES,
  type AppUpload,
  type Build,
} from "../../src/types/apps.ts";
import type { HostResult } from "../../src/types/host-protocol.ts";
import { keyCodes } from "../../src/types/keys.ts";
import type { MachineState } from "../../src/types/machines.ts";
import type {
  KeptFile,
  Operation,
  TimelineEntry,
} from "../../src/types/tests.ts";
import { client } from "../lib/client.ts";
import { cases, type Case } from "./cases.ts";
import { appFile } from "./files.ts";

const { values } = parseArgs({
  options: {
    url: { type: "string", default: "http://127.0.0.1:8400" },
    files: { type: "string", default: "." },
    programs: { type: "string", default: "." },
    only: { type: "string", default: "" },
    jobs: { type: "string", default: "2" },
    out: { type: "string" },
  },
});
const headers = { Authorization: `Bearer ${process.env.FRESHBOOT_KEY ?? ""}` };
const api = client(values.url, headers);

const builds = new Map<string, Promise<string>>();

/** Gives an app to the server, once for all cases with it. */
function addBuild(file: string): Promise<string> {
  const add = async () => {
    const content = await fs.openAsBlob(file);
    const { id } = await api.call<AppUpload>("POST", "/app-uploads", {
      name: path.basename(file),
      size: content.size,
    });
    for (let at = 0; at < content.size; at += CHUNK_BYTES) {
      const response = await fetch(
        `${values.url}/api/v1/app-uploads/${id}?offset=${at}`,
        {
          method: "PUT",
          headers: { ...headers, "Content-Type": "application/octet-stream" },
          body: content.slice(at, at + CHUNK_BYTES),
        },
      );
      if (!response.ok) throw new Error(await response.text());
    }
    const build = await api.call<Build>("POST", "/builds", { uploads: [id] });
    return build.id;
  };
  const adding = builds.get(file) ?? add();
  builds.set(file, adding);
  return adding;
}

const ends = ["opened", "no_window", "unverified", "failed"];

/** Waits until the machine is done with the app, or with letting go of it. */
async function outcome(id: string, test: string): Promise<MachineState> {
  for (const end = Date.now() + 15 * 60_000; Date.now() < end;) {
    const { state } = await api.machine(id);
    if (ends.includes(state.state)) return state;
    if (state.state === "ready") {
      // It is ready before the file goes in as well.
      const { items } = await api.call<{ items: TimelineEntry[] }>(
        "GET",
        `/tests/${test}/timeline`,
      );
      const install = items.findLast(
        ({ operation }) => operation?.kind === "install",
      )?.operation;
      if (install && install.state !== "running") {
        const done = await api.call<Operation>(
          "GET",
          `/operations/${install.id}`,
        );
        const { state: now } = await api.machine(id);
        const opens = done.kind === "install" && done.result?.apps.length;
        if (now.state === "ready" && !opens) return now;
      }
    }
    await sleep(100);
  }
  throw new Error("nothing came out of it in 15 minutes");
}

const installed = async (id: string) =>
  (await api.call<HostResult<"machine.apps">>("GET", `/machines/${id}/apps`))
    .apps;

async function until(what: string, seconds: number, check: () => unknown) {
  for (const end = Date.now() + seconds * 1000; Date.now() < end;) {
    if (await check()) return;
    await sleep(500);
  }
  throw new Error(`${what} did not happen in ${seconds} s`);
}

/** Presses the first key and then Enter until it is done, and once more. */
async function press(id: string, first: string, done: () => Promise<boolean>) {
  const { socket, send } = await api.watch(id, () => {});
  send({ type: "wantControl", take: true });
  const tap = async (key: string) => {
    await sleep(3000);
    const code = keyCodes[key] ?? 0;
    send({ type: "key", code, down: true });
    await sleep(60);
    send({ type: "key", code, down: false });
  };
  try {
    await tap(first);
    await until("the installation by hand", 90, async () => {
      await tap("Enter");
      return done();
    });
    await tap("Enter");
  } finally {
    socket.close();
    await once(socket, "close");
  }
}

const wrong: string[] = [];
const times: string[] = [];

async function runCase(one: Case) {
  const name = `${one.system}: ${one.name}`;
  const problems: string[] = [];
  const check = (what: string, value: string, pattern?: RegExp) => {
    if (pattern && !pattern.test(value)) {
      problems.push(`${what} is not like ${pattern}: ${value || "nothing"}`);
    }
  };
  let build: string;
  if (one.url) {
    build = (
      await api.call<Build>("POST", "/builds", { link: one.url, as: "web" })
    ).id;
  } else {
    const file =
      (await appFile(values.files, one.file ?? "")) ??
      (await appFile(values.programs, one.file ?? ""));
    if (!file) {
      console.log(`skipped  ${name}: there is no ${one.file}`);
      return;
    }
    build = await addBuild(file);
  }
  const file = one.pick
    ? (await api.call<Build>("GET", `/builds/${build}`)).files[0]?.id
    : undefined;
  const began = Date.now();
  const test = await api.open({
    name: one.name,
    build,
    systems: [{ system: one.system, ...(file && { file }) }],
    record: false,
    ...(!one.url && { install: one.mode ?? "quiet" }),
  });
  const id = test.machines[0]?.id ?? "";
  try {
    const seen = await outcome(id, test.id);
    const seconds = ((Date.now() - began) / 1000).toFixed(1);
    const says = "message" in seen ? (seen.message ?? "") : "";
    const title = "window" in seen ? seen.window.title : "";
    const lines = ("details" in seen && seen.details) || [];
    if (seen.state !== one.wants) problems.push(`it is ${seen.state}`);
    check("the sentence", says, one.says);
    check("the window", title, one.window);
    check("the lines", lines.join("\n"), one.line);
    if (seen.state === "opened") {
      times.push(`${seconds.padStart(6)} s  ${name}`);
      if (!title) problems.push("no window was named");
    }
    if (seen.state !== "ready") {
      const pictures = async () =>
        (
          await api.call<{ items: KeptFile[] }>(
            "GET",
            `/tests/${test.id}/artifacts`,
          )
        ).items.find((file) => file.moment === seen.state && file.sha256);
      await until("its screenshot", 30, pictures);
      const picture = await pictures();
      if (values.out && picture) {
        const response = await fetch(
          `${values.url}/api/v1/artifacts/${picture.id}`,
          { headers },
        );
        const file = `${name.replace(/[^\w.-]+/g, "_")}.png`;
        fs.writeFileSync(
          path.join(values.out, file),
          Buffer.from(await response.arrayBuffer()),
        );
      }
    }
    console.log(
      `${problems.length ? "WRONG" : "ok   "}    ${name}: ${seen.state} after ${seconds} s${title && ` | ${title}`}${says && ` | ${says}`}`,
    );
    for (const line of lines) console.log(`           ${line}`);
    if (!problems.length) await after(one, id);
  } catch (error) {
    problems.push(error instanceof Error ? error.message : String(error));
  } finally {
    await api.call("POST", `/tests/${test.id}/close`).catch(() => {});
  }
  for (const problem of problems) console.log(`           wrong: ${problem}`);
  if (problems.length) wrong.push(name);
}

/** What a case wants after the app was opened. */
async function after({ later, click, uninstall }: Case, id: string) {
  if (later) {
    await until(`"${later.wants}"`, 120, async () => {
      const { state } = await api.machine(id);
      if (state.state !== later.wants) return false;
      const says = "message" in state ? (state.message ?? "") : "";
      if (!later.says.test(says)) throw new Error(`later it says: ${says}`);
      console.log(`           later: ${says}`);
      return true;
    });
  }
  if (click) {
    await press(id, click.first, async () =>
      (await installed(id)).some((app) => click.installs.test(app.name)),
    );
    const app = (await installed(id)).find((one) =>
      click.installs.test(one.name),
    );
    const target = { kind: "app", id: app?.id };
    const opened = await api.act(id, "launch", { target });
    const { state } = await api.machine(id);
    if (state.state !== "opened") {
      throw new Error(
        `after the clicks it is ${state.state}: ${JSON.stringify(opened.error)}`,
      );
    }
    console.log(`           clicked through and opened ${app?.name}`);
  }
  if (uninstall) {
    const app = (await installed(id)).find((one) => uninstall.test(one.name));
    if (!app) throw new Error("the app is not in the list of installed apps");
    let done = await api.act(id, "uninstall", { app: app.id });
    await until("the uninstallation", 300, async () => {
      if (done.state !== "running") return true;
      done = await api.call<Operation>("GET", `/operations/${done.id}`);
      return false;
    });
    if (done.state !== "done") {
      throw new Error(`uninstall: ${done.error?.message}`);
    }
    if ((await installed(id)).some((one) => one.id === app.id)) {
      throw new Error("it is still there after it was uninstalled");
    }
    console.log(`           uninstalled ${app.name}`);
  }
}

if (values.out) fs.mkdirSync(values.out, { recursive: true });
const waiting = cases.filter(({ system, name }) =>
  `${system}: ${name}`.includes(values.only),
);
if (!waiting.length) throw new Error("no case has that in its name");
await Promise.all(
  Array.from({ length: Number(values.jobs) }, async () => {
    for (let one = waiting.shift(); one; one = waiting.shift()) {
      await runCase(one).catch((error: unknown) => {
        console.log(`WRONG    ${one.system}: ${one.name}: ${String(error)}`);
        wrong.push(`${one.system}: ${one.name}`);
      });
    }
  }),
);
console.log(`\nFrom the click to the open app:\n${times.sort().join("\n")}`);
if (wrong.length) {
  console.log(`\n${wrong.length} went wrong:\n${wrong.join("\n")}`);
  process.exit(1);
}
