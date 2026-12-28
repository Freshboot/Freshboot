// Installs apps on real machines and checks the lists of what they changed.
//
//   FRESHBOOT_KEY=<API key> node e2e/apps/changes.ts --url http://127.0.0.1:8400 \
//     --files <folder for the downloads> --programs <folder of programs/build.sh>
//
// Each system does nothing first, then gets an installer that is known to the
// last file, then a large app. Options: --only <text> runs those with it in
// "system: idle", "system: known" or "system: large", --out <folder> keeps each
// list, --idle <seconds> is how long the first machine does nothing.
import fs from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import {
  type ChangeEntry,
  type ChangeSummary,
} from "../../src/types/changes.ts";
import type { HostResult } from "../../src/types/host-protocol.ts";
import type { KeptFile, Operation } from "../../src/types/tests.ts";
import { client } from "../lib/client.ts";
import { appFile } from "./files.ts";
import { giver } from "./give.ts";
import { known, large } from "./known.ts";

const { values } = parseArgs({
  options: {
    url: { type: "string", default: "http://127.0.0.1:8400" },
    files: { type: "string", default: "." },
    programs: { type: "string", default: "." },
    only: { type: "string", default: "" },
    out: { type: "string" },
    idle: { type: "string", default: "60" },
  },
});
/** The most it may take on Windows, where it is the slowest. */
const MOST_MS = 15_000;
const headers = { Authorization: `Bearer ${process.env.FRESHBOOT_KEY ?? ""}` };
const api = client(values.url, headers);
const addBuild = giver(values.url, headers);

interface List {
  summary: ChangeSummary;
  entries: ChangeEntry[];
}
const wrong: string[] = [];

async function until<T>(what: string, seconds: number, find: () => Promise<T>) {
  for (const end = Date.now() + seconds * 1000; Date.now() < end;) {
    const found = await find();
    if (found) return found;
    await sleep(500);
  }
  throw new Error(`${what} did not happen in ${seconds} s`);
}

const finished = (operation: Operation) =>
  until(operation.kind, 600, async () => {
    const now = await api.call<Operation>("GET", `/operations/${operation.id}`);
    if (now.state === "running") return null;
    if (now.state !== "done") throw new Error(now.error?.message);
    return now;
  });

async function read(name: string, { id }: KeptFile): Promise<List> {
  const list = await api.call<List>("GET", `/artifacts/${id}/changes/download`);
  const { tookMs, total, hidden } = list.summary;
  console.log(
    `${name}: ${tookMs} ms, ${total.added} added, ${total.changed} changed, ${total.removed} removed, hidden ${JSON.stringify(hidden)}`,
  );
  if (name.startsWith("windows") && tookMs > MOST_MS)
    wrong.push(`${name} took ${tookMs} ms`);
  if (values.out) {
    const file = `${name.replace(/[^\w.-]+/g, "_")}.json`;
    fs.writeFileSync(path.join(values.out, file), JSON.stringify(list));
  }
  return list;
}

function compare(name: string, { entries }: List, wanted: string[]) {
  const found = entries
    .filter(({ hidden }) => !hidden)
    .map((one) => {
      // Their own names are new each time.
      const byTitle = ["programs", "firewall"];
      const title = byTitle.includes(one.section) && one.title;
      const { section, change, marks = [] } = one;
      const name = one.name.replace(/^ROOT\\.*/, `ROOT\\${one.value}`);
      return [section, change, title || name, ...marks].join(" ");
    });
  for (const { title, value, size, permissions } of entries)
    if (permissions)
      console.log(
        `   ${title} ${value}, ${size} bytes, asks for ${permissions.length}: ${permissions.join(" ")}`,
      );
  const more = found.filter((line) => !wanted.includes(line));
  const less = wanted.filter((line) => !found.includes(line));
  for (const line of more) console.log(`   too much: ${line}`);
  for (const line of less) console.log(`   missing:  ${line}`);
  if (more.length || less.length) wrong.push(name);
}

/** One machine, with the lists that are made by themselves. */
async function machineOf(system: string, build?: string) {
  const { id: test, machines } = await api.open({
    name: `Changes on ${system}`,
    systems: [{ system }],
    record: false,
    ...(build && { build }),
  });
  const id = machines[0]!.id;
  const list = (moment: KeptFile["moment"]) =>
    until(`the list (${moment})`, 900, async () => {
      const { state } = await api.machine(id);
      if (state.state === "failed") throw new Error(state.message);
      const { items } = await api.call<{ items: KeptFile[] }>(
        "GET",
        `/tests/${test}/artifacts`,
      );
      return items.find(
        (file) => file.kind === "changes" && file.moment === moment,
      );
    });
  const close = () => api.call("POST", `/tests/${test}/close`);
  return { id, list, close };
}

async function idle(name: string, system: string) {
  const machine = await machineOf(system);
  try {
    // The first machine may have to wait until its system is saved again.
    await until("ready", 600, async () => {
      return (await api.state(machine.id)) === "ready";
    });
    await sleep(Number(values.idle) * 1000);
    await finished(await api.act(machine.id, "changes"));
    compare(name, await read(name, await machine.list(null)), []);
  } finally {
    await machine.close();
  }
}

async function app(name: string, system: string, file: string) {
  const found =
    (await appFile(values.files, file)) ??
    (await appFile(values.programs, file));
  if (!found) throw new Error(`there is no ${file}`);
  const machine = await machineOf(system, await addBuild(found));
  const wants = known[system]?.file === file ? known[system] : null;
  try {
    const list = await read(name, await machine.list("installed"));
    if (wants) compare(name, list, wants.installed);
    else if (list.summary.total.added < 100) wrong.push(`${name} is too small`);
    const { apps } = await api.call<HostResult<"machine.apps">>(
      "GET",
      `/machines/${machine.id}/apps`,
    );
    const installed = apps.find(({ name }) => /demo|codium|vlc/i.test(name));
    if (!installed) throw new Error("the app is not in the list of apps");
    // The uninstaller of a large app gives up while the app is starting.
    await until("the app opening", 300, async () => {
      const state = await api.state(machine.id);
      return ["opened", "no_window", "unverified"].includes(state);
    });
    await finished(
      await api.act(machine.id, "uninstall", { app: installed.id }),
    );
    const after = `${name}, uninstalled`;
    const left = await read(after, await machine.list("uninstalled"));
    if (wants) compare(after, left, wants.left);
    else if (left.summary.total.added >= list.summary.total.added) {
      wrong.push(`${after}: nothing went away`);
    }
  } finally {
    await machine.close();
  }
}

if (values.out) fs.mkdirSync(values.out, { recursive: true });
const all = Object.entries(known).flatMap(([system, { file }]) => [
  { name: `${system}: idle`, run: (name: string) => idle(name, system) },
  { name: `${system}: known`, run: (name: string) => app(name, system, file) },
  ...(large[system]
    ? [
        {
          name: `${system}: large`,
          run: (name: string) => app(name, system, large[system]!),
        },
      ]
    : []),
]);
for (const { name, run } of all) {
  if (!name.includes(values.only)) continue;
  await run(name).catch((error: unknown) => {
    console.log(`${name}: ${String(error)}`);
    wrong.push(name);
  });
}
if (wrong.length) {
  console.log(`\n${wrong.length} went wrong:\n${wrong.join("\n")}`);
  process.exit(1);
}
