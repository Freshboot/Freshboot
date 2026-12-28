// Ends the programs of a running container with kill -9 while machines start,
// install, record or close, and while a system is saved or built, and checks
// what is left: the right state, a reason that a person can read, no programs or
// folders, and that the next machine opens. Run it where the container runs, while nobody uses it.
//
//   node scripts/bench/break.mjs --account <file> --container <name> --system debian-13
//
// The file has {"username", "password"} of an admin. Options: --url, --only
// <text> for the cases with it in "phase: program". A phone needs a container
// without spares (FRESHBOOT_SPARES=android-17-phone=0).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import { HOST, look, SERVER, signIn, until } from "../../e2e/lib/container.ts";

const { values } = parseArgs({
  options: {
    url: { type: "string", default: "http://127.0.0.1:8400" },
    account: { type: "string" },
    container: { type: "string", default: "freshboot" },
    system: { type: "string", default: "debian-13" },
    only: { type: "string", default: "" },
  },
});
const { programs, shell } = look(values.container);
const account = JSON.parse(fs.readFileSync(values.account, "utf8"));
let api = await signIn(values.url, account);
const { system } = values;
const isPhone = system.startsWith("android");
const MACHINE = isPhone ? "qemu-system-x86_64-headless" : "qemu-system-x86_64";
const FFMPEG = "ffmpeg";

/** A package that installs for so long that something can happen. */
function slowApp() {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "freshboot-"));
  fs.mkdirSync(`${folder}/slow/DEBIAN`, { recursive: true });
  fs.writeFileSync(
    `${folder}/slow/DEBIAN/control`,
    "Package: slow\nVersion: 1\nArchitecture: all\nMaintainer: Freshboot <mail@freshboot.site>\nDescription: Slow\n",
  );
  fs.writeFileSync(`${folder}/slow/DEBIAN/postinst`, "#!/bin/sh\nsleep 15\n", {
    mode: 0o755,
  });
  execFileSync("dpkg-deb", [
    "--root-owner-group",
    "--build",
    `${folder}/slow`,
    `${folder}/slow.deb`,
  ]);
  return `${folder}/slow.deb`;
}

const running = async (name) =>
  (await programs()).filter((program) => program.name === name);
const kill = async (name) => {
  const found = await until(`${name} runs`, async () => {
    const list = await running(name);
    return list.length > 0 && list;
  });
  await shell(`kill -9 ${found.map(({ pid }) => pid).join(" ")} || true`);
};

const hostReady = () =>
  until(
    "the host is connected and has the system",
    async () => {
      const { items } = await api.call("GET", "/hosts");
      return items.some(
        (host) =>
          host.state === "connected" &&
          host.systems.some(
            ({ id, state }) => id === system && state === "ready",
          ),
      );
    },
    120,
  );
const open = (options) =>
  api.open({ name: "Broken on purpose", systems: [{ system }], ...options });
const reach = (id, ...states) =>
  until(
    `it is ${states.join(" or ")}`,
    async () => states.includes(await api.state(id)),
    isPhone ? 900 : 300,
  );

const canInstall = system.startsWith("debian") || system.startsWith("ubuntu");
const slow = canInstall ? (await api.addBuild(slowApp())).id : null;

/** Each gives a machine that is in this phase right now. */
const phases = {
  starting: async () => (await open()).machines[0].id,
  open: async () => {
    const { id } = (await open()).machines[0];
    await reach(id, "ready");
    return id;
  },
  ...(slow && {
    installing: async () => {
      const { id } = (await open({ build: slow })).machines[0];
      await reach(id, "installing");
      await sleep(2000);
      return id;
    },
  }),
  recording: async () => {
    const { id } = (await open({ record: true })).machines[0];
    await reach(id, "ready");
    await sleep(4000);
    return id;
  },
  closing: async () => {
    const test = await open({ record: true });
    const { id } = test.machines[0];
    await reach(id, "ready");
    await sleep(2000);
    void api.call("POST", `/tests/${test.id}/close`).catch(() => {});
    await sleep(30);
    return id;
  },
};

/** What may be true after that, once everything is quiet again. */
const expected = {
  [SERVER]: {
    starting: ["ready"],
    open: ["ready"],
    recording: ["ready"],
    installing: ["ready", "opened", "no_window", "failed"],
  },
  [HOST]: {},
  [MACHINE]: {},
  [FFMPEG]: {
    starting: ["ready"],
    open: ["ready"],
    recording: ["ready"],
    installing: ["ready", "installing", "opened", "no_window", "failed"],
  },
};

const { items } = await api.call("GET", "/systems");
assert(
  items.some(({ id }) => id === system),
  `there is no system ${system}`,
);
await hostReady();

let wrong = 0;
/** Runs one case, and says how it went. */
async function check(name, begin) {
  if (!name.includes(values.only)) return;
  try {
    console.log(`ok: ${name}: ${await begin()}`);
  } catch (error) {
    wrong++;
    console.log(`WRONG: ${name}: ${error.message} | ${error.cause ?? ""}`);
    await hostReady().catch(() => {});
  }
}
const nothingLeft = () =>
  until("nothing is left", async () => {
    const left = [...(await running(MACHINE)), ...(await running(FFMPEG))];
    const folders = await shell(
      "ls /data/machines /data/phones 2>/dev/null | grep -v : || true",
    );
    if (left.length || folders)
      throw new Error(`${left.map((one) => one.name)} ${folders}`);
    return true;
  });
const nextOpens = async () => {
  const next = await open();
  await reach(next.machines[0].id, "ready");
  await api.call("POST", `/tests/${next.id}/close`);
  await reach(next.machines[0].id, "closed");
};
const signInAgain = async () => {
  api = await until("the server is back", () => signIn(values.url, account));
};

for (const [phase, begin] of Object.entries(phases)) {
  for (const program of [SERVER, HOST, MACHINE, FFMPEG]) {
    // Nothing is filmed before a machine is open, or after it closes.
    if (program === FFMPEG && phase !== "recording") continue;
    await check(`${phase}: ${program}`, async () => {
      const id = await begin();
      if (program === MACHINE && phase === "closing") {
        await kill(program).catch(() => {}); // It may be gone already.
      } else await kill(program);
      if (program === SERVER) await signInAgain();
      await hostReady();
      const right = expected[program][phase] ?? ["closed"];
      await reach(id, ...right);
      const machine = await api.machine(id);
      const why = machine.failure?.message ?? "";
      if (right[0] === "closed" && phase !== "closing")
        assert(why, "nobody is told why");
      let films = "";
      if (phase === "recording" && machine.state.state === "closed") {
        films = await until("the film is kept", async () => {
          const { items } = await api.call(
            "GET",
            `/tests/${machine.test}/artifacts`,
          );
          const found = items.filter(({ kind }) => kind === "recording");
          return found.length > 0 && ` | film: ${JSON.stringify(found)}`;
        });
      }
      await api.call("POST", `/tests/${machine.test}/close`).catch(() => {});
      await nothingLeft();
      await nextOpens();
      return `${machine.state.state} | ${why || "no message"}${films}`;
    });
  }
}

// The host saves a system that has no saved state when it starts.
for (const program of [SERVER, HOST, MACHINE]) {
  await check(`saving: ${program}`, async () => {
    await shell(`rm -rf /data/systems/${system}/*/saved*`);
    await kill(HOST);
    // After many crashes the host waits for half a minute until it starts.
    await until(
      "the system is saved",
      async () => {
        const list = await shell(
          `ls /data/systems/${system}/*/saved/* || true`,
        );
        const began = isPhone || list.includes("disk.qcow2");
        return began && (await running(MACHINE)).length;
      },
      120,
    );
    await sleep(isPhone ? 20_000 : 3000);
    await kill(program);
    if (program === SERVER) await signInAgain();
    await hostReady();
    const { id, test } = (await open()).machines[0];
    await reach(id, "ready", "closed");
    const why = (await api.machine(id)).failure?.message;
    await api.call("POST", `/tests/${test}/close`).catch(() => {});
    if (why) await nextOpens(); // It was in line when the save broke.
    await nothingLeft();
    return why ?? "the next machine waits until it is saved again";
  });
}

// A build of a system that is there already. The old one stays usable.
for (const program of [SERVER, HOST, MACHINE]) {
  await check(`building: ${program}`, async () => {
    const find = async () => {
      const { items } = await api.call("GET", "/hosts");
      return {
        host: items[0].id,
        ...items[0].systems.find(({ id }) => id === system),
      };
    };
    const { host, licenses } = await find();
    await api.call("POST", `/hosts/${host}/systems/${system}/build`, {
      accepted: licenses,
    });
    await until("it installs", async () => (await find()).build?.screen, 900);
    await sleep(5000);
    await kill(program);
    if (program === SERVER) await signInAgain();
    await hostReady();
    if (program !== MACHINE) {
      // The host goes on with it, also after its own end.
      assert((await find()).build, "the build is gone");
      await api.call("POST", `/hosts/${host}/systems/${system}/cancel`);
    }
    const after = await until("the build ended", async () => {
      const now = await find();
      return !now.build && now;
    });
    await nextOpens();
    await nothingLeft();
    return `${after.state} | ${after.error?.message ?? "no message"}`;
  });
}
process.exitCode = wrong ? 1 : 0;
