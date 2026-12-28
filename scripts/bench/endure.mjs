// Opens, uses and closes machines for hours, and says what grew: programs, open
// files, memory, threads, folders and disk. Run it where the container runs.
//
//   node scripts/bench/endure.mjs --account <file> --container <name> --hours 3
//
// The file has {"username", "password"} of an admin. Options: --url, --systems
// <ids> for some systems only, --at-once <n> machines, --out <file> keeps every
// count. About a third installs an app when the server has builds of any. It
// ends with 1 when something grew or a machine did not work.
import fs from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import {
  HOST,
  look,
  SERVER,
  run,
  signIn,
  until,
} from "../../e2e/lib/container.ts";

const { values } = parseArgs({
  options: {
    url: { type: "string", default: "http://127.0.0.1:8400" },
    account: { type: "string" },
    container: { type: "string", default: "freshboot" },
    hours: { type: "string", default: "3" },
    systems: { type: "string" },
    "at-once": { type: "string", default: "2" },
    out: { type: "string" },
  },
});
const { programs, the, shell } = look(values.container);
const account = JSON.parse(fs.readFileSync(values.account, "utf8"));
const api = await signIn(values.url, account);
const end = Date.now() + Number(values.hours) * 3600_000;
const failures = [];
let opened = 0;

/** Where a machine can be used, with or without an app. */
const done = new Set(["ready", "opened", "no_window", "unverified"]);

const say = (text) => console.log(new Date().toISOString(), text);
const any = (list) => list[Math.floor(Math.random() * list.length)];

async function count() {
  const all = await programs();
  const inside = async (part) => {
    const { pid, uid } = await the(part);
    const [files, threads, memory] = (
      await run(
        ...["exec", "--user", String(uid), values.container, "sh", "-c"],
        `ls /proc/${pid}/fd | wc -l; ls /proc/${pid}/task | wc -l; sed -n 's/^RssAnon:[^0-9]*\\([0-9]*\\).*/\\1/p' /proc/${pid}/status`,
      )
    )
      .split("\n")
      .map(Number);
    return { files, threads, memoryMb: Math.round(memory / 1024) };
  };
  const mb = async (folder) =>
    Number.parseInt(await shell(`du -sm ${folder} | cut -f1`));
  return {
    at: new Date().toISOString(),
    opened,
    programs: all.length - 1, // Without the one that looks.
    server: await inside(SERVER),
    host: await inside(HOST),
    folders: Number(await shell("ls /data/machines /data/phones | wc -w")),
    systemsMb: await mb("/data/systems"),
    cacheMb: await mb("/data/cache"),
    waitingMb: await mb("/data/artifacts"),
    databaseMb: await mb("/data/db"),
    resultsMb: await mb("/data/results"),
  };
}

/** Uses a machine like a person who has no plan. */
async function use(machine) {
  const { id } = machine;
  const frames = { count: 0 };
  const { socket } = await api.watch(id, () => frames.count++);
  await until(
    "a picture",
    () => frames.count > 0 || socket.readyState === socket.CLOSED,
  );
  const things = [
    () =>
      api.call("POST", `/machines/${id}/input`, {
        events: [
          { type: "click", x: 200, y: 300, button: "left", count: 1 },
          { type: "key", key: "Escape", action: "press" },
        ],
      }),
    () => api.act(id, "screenshot"),
    () => api.act(id, "command", { command: "echo hello" }),
    () => api.call("GET", `/machines/${id}/logs`).catch(() => {}),
    () => api.act(id, "wipe"),
    () => sleep(5000),
  ];
  for (let left = 1 + Math.floor(Math.random() * 4); left > 0; left--) {
    await any(things)();
    await until(
      "the machine is ready",
      async () => done.has(await api.state(id)),
      120,
    );
  }
  socket.close();
}

/** One test from the start to the end. Some are closed before they are open. */
async function once(systems) {
  const system = any(systems);
  const fitting = builds.filter(({ picks }) =>
    picks.some((pick) => pick.system === system && pick.file),
  );
  const build = Math.random() < 0.3 ? any(fitting)?.id : undefined;
  const test = await api.open({
    name: "Endurance",
    systems: [{ system }],
    ...(build && { build }),
    record: Math.random() < 0.7,
  });
  opened++;
  try {
    if (Math.random() < 0.15) return await sleep(Math.random() * 1500);
    const [machine] = test.machines;
    await until(
      `${system} is ready`,
      async () => {
        const { state, failure } = await api.machine(machine.id);
        if (failure) throw new Error(failure.message);
        return build ? done.has(state.state) : state.state === "ready";
      },
      300,
    );
    await use(machine);
  } catch (error) {
    failures.push(system);
    say(`${system}, test ${test.id}: ${error.message} ${error.cause ?? ""}`);
  } finally {
    await api.call("POST", `/tests/${test.id}/close`);
    await until(
      "the test is over",
      async () =>
        (await api.call("GET", `/tests/${test.id}`)).state === "finished",
    );
  }
}

const { items } = await api.call("GET", "/systems");
const systems =
  values.systems?.split(",") ??
  items
    .filter(({ hosts }) => hosts.some(({ state }) => state === "ready"))
    .map(({ id }) => id);
const builds = [];
for (const { id } of (await api.call("GET", "/apps")).items) {
  const { items } = await api.call("GET", `/apps/${id}/builds`);
  builds.push(...items.filter(({ state }) => state === "ready"));
}
say(`with ${builds.length} builds and ${systems.join(", ")}`);

const counts = [];
while (Date.now() < end) {
  // Everything is closed between the rounds, so the counts can be compared.
  const until = Math.min(end, Date.now() + 9 * 60_000);
  await Promise.all(
    Array.from({ length: Number(values["at-once"]) }, async () => {
      while (Date.now() < until) await once(systems);
    }),
  );
  await sleep(60_000); // The film of the last ones, and a new spare.
  counts.push(await count());
  say(JSON.stringify(counts.at(-1)));
  if (values.out) fs.writeFileSync(values.out, JSON.stringify(counts, null, 2));
}

// The first round has what is made once, so it doesn't count.
const middle = (part) => {
  const sorted = part.toSorted((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
};
const half = Math.ceil((counts.length + 1) / 2);
const grew = [];
/** Compares the first half with the second one. */
const compare = (name, value, most, pick = middle) => {
  const before = pick(counts.slice(1, half).map(value));
  const after = pick(counts.slice(half).map(value));
  say(`${name}: ${before} before, ${after} after`);
  if (after > most(before)) grew.push(name);
};
const same = (before) => before;
const little = (before) => before * 1.15 + 10;
if (counts.length < 4) throw new Error("that was too short to compare");
compare("programs", (one) => one.programs, same);
compare("folders of machines", (one) => one.folders, same);
for (const part of ["server", "host"]) {
  compare(`open files of the ${part}`, (one) => one[part].files, little);
  compare(`threads of the ${part}`, (one) => one[part].threads, little);
  // Most of it waits to be collected, so the lowest is closest to what is kept.
  compare(
    `lowest MB of the ${part}`,
    (one) => one[part].memoryMb,
    little,
    (all) => Math.min(...all),
  );
}
compare("MB of systems", (one) => one.systemsMb, little);
compare("MB of the cache", (one) => one.cacheMb, little);
compare("MB on the way to the server", (one) => one.waitingMb, little);
const [first, last] = [counts[0], counts.at(-1)];
const each = (key) =>
  (((last[key] - first[key]) * 1024) / (last.opened - first.opened)).toFixed(1);
say(`each test keeps ${each("resultsMb")} KB of results`);
say(`and ${each("databaseMb")} KB in the database`);
say(`${opened} machines opened, ${failures.length} did not work`);
if (grew.length) say(`these grew: ${grew.join(", ")}`);
process.exitCode = grew.length || failures.length ? 1 : 0;
