// Uses the image with one real machine, over the API. scripts/test-image.sh
// starts it with a volume that has the system test-linux.
//   node scripts/test-image.mjs <image> <volume> [port] [options for docker run]
// DOCKER=podman uses Podman.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { randomBytes } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { client } from "../e2e/lib/client.ts";

const [image, volume, port = "8400", ...options] = process.argv.slice(2);
assert(image && volume, "needs an image and a volume");
const url = `http://127.0.0.1:${port}`;
const name = `${volume}-app`;
const account = {
  username: "admin",
  password: randomBytes(16).toString("hex"),
};
const docker = process.env.DOCKER ?? "docker";
const run = async (...args) =>
  (await promisify(execFile)(docker, args)).stdout.trim();

/** Tries until it is true, and says what it waited for when it never is. */
async function until(what, check, seconds = 60) {
  const end = Date.now() + seconds * 1000;
  let last;
  while (Date.now() < end) {
    try {
      const value = await check();
      if (value) return value;
    } catch (error) {
      last = error;
    }
    await sleep(200);
  }
  throw new Error(`waited ${seconds} s for: ${what}`, { cause: last });
}

const say = (text) => console.log(`ok: ${text}`);

/** Exactly what compose.yaml gives it. In the foreground, so it ends with us. */
async function start() {
  const container = spawn(
    docker,
    // prettier-ignore
    ["run", "--rm", "--name", name, "--device", "/dev/kvm", "--stop-timeout", "15",
      "--publish", `127.0.0.1:${port}:8400`, "--volume", `${volume}:/data`, ...options, image],
    { stdio: "inherit" },
  );
  const ended = once(container, "exit").then(([code]) => code);
  await until("the container is healthy", async () => {
    await run("exec", name, "freshboot-start", "health");
    return true;
  });
  // In an object, or this would wait for the end.
  return { ended };
}

/** The programs in the container with their user and rights. */
async function programs() {
  const list = await run(
    ...["exec", name, "sh", "-c"],
    "for p in /proc/[0-9]*; do echo pid ${p#/proc/}; echo Program: $(basename \"$(tr '\\0' '\\n' < $p/cmdline | head -n 1)\"); cat $p/status; done 2>/dev/null",
  );
  return list.split(/^pid /m).flatMap((text) => {
    const field = (key) =>
      new RegExp(`^${key}:\\s+(\\S+)`, "m").exec(text)?.[1] ?? "";
    return field("Program")
      ? [
          {
            pid: Number.parseInt(text),
            name: field("Program"),
            uid: Number(field("Uid")),
            rights: Number.parseInt(field("CapBnd"), 16),
            effective: Number.parseInt(field("CapEff"), 16),
            noNewPrivileges: field("NoNewPrivs") === "1",
            seccomp: field("Seccomp"),
          },
        ]
      : [];
  });
}

const the = async (part) => {
  const found = (await programs()).filter(({ name }) => name === part);
  assert.equal(found.length, 1, `there is one ${part}`);
  return found[0];
};
const crash = async (part) =>
  run("exec", name, "sh", "-c", `kill -9 ${(await the(part)).pid}`);
const SERVER = "node";
const HOST = "freshboot-host";
const MACHINE = "qemu-system-x86_64";

const signIn = async (path) => {
  const response = await fetch(`${url}/api/v1/auth/${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(account),
  });
  assert(response.ok, `${path} answered ${response.status}`);
  const cookie = response.headers.getSetCookie()[0]?.split(";")[0] ?? "";
  return client(url, { Cookie: cookie });
};

const systemReady = (api) =>
  until(
    "the host is connected and its system is ready",
    async () => {
      const { items } = await api.call("GET", "/hosts");
      const system = items[0]?.systems.find(({ id }) => id === "test-linux");
      return items[0]?.state === "connected" && system?.state === "ready";
    },
    240,
  );

const open = async (api) => {
  const test = await api.open({
    name: "Image test",
    systems: [{ system: "test-linux" }],
  });
  const { id } = test.machines[0];
  await until("the machine is ready", async () => {
    const { state, failure } = await api.machine(id);
    assert.equal(failure, null);
    return state.state === "ready";
  });
  return { id, test: test.id };
};

const shell = async (api, id, command) => {
  const { result, state } = await api.act(id, "command", { command });
  assert.equal(state, "done");
  return result;
};

let { ended } = await start();
try {
  let api = await signIn("setup");
  await systemReady(api);
  say("it starts and takes the first account");

  const { id } = await open(api);
  const frames = [];
  const screen = await api.watch(id, (frame) => frames.push(frame));
  await until("a picture", () => frames.some(({ type }) => type === "tiles"));
  screen.socket.close();
  const text = "Typed in a real machine";
  await until("the text was typed", async () => {
    await api.call("POST", `/machines/${id}/input`, {
      events: [
        { type: "click", x: 200, y: 150, button: "left", count: 1 },
        { type: "key", key: "Enter", action: "press" },
        { type: "text", text: `echo ${text} > /tmp/typed` },
        { type: "key", key: "Enter", action: "press" },
      ],
    });
    await sleep(300);
    const { stdout } = await shell(api, id, "cat /tmp/typed");
    return stdout.trim() === text;
  });
  say("a real machine shows its screen and takes keys");

  for (const part of [SERVER, HOST, MACHINE]) {
    const { uid, rights, effective, noNewPrivileges, seccomp } =
      await the(part);
    console.log(
      `${part}: user ${uid}, rights ${effective.toString(16)}, most ${rights.toString(16)}`,
    );
    assert(noNewPrivileges, `${part} can't get new rights`);
    assert.equal(seccomp, "2", `${part} has a seccomp filter`);
    // The host makes a user for each machine. Nothing else has any right.
    // They are CHOWN, DAC_OVERRIDE, FOWNER, KILL, SETGID and SETUID.
    assert.equal(rights & ~0xeb, 0, `${part} has only the rights it needs`);
    if (part !== HOST) {
      assert.notEqual(uid, 0);
      assert.equal(effective, 0);
    }
  }
  say("every program has only the rights it needs");

  // The gateway of the container is this computer, with the port of Freshboot.
  const gateway = await run(
    ...["inspect", "-f"],
    "{{range .NetworkSettings.Networks}}{{.Gateway}}{{end}}",
    name,
  );
  const reach = async (address, to) =>
    (
      await shell(
        api,
        id,
        `timeout 5 bash -c 'exec 3<>/dev/tcp/${address}/${to}' 2>/dev/null`,
      )
    ).exitCode === 0;
  await until("a machine has internet", async () => {
    if (await reach("deb.debian.org", 80)) return true;
    const { stdout } = await shell(
      api,
      id,
      "ip -br address; cat /etc/resolv.conf; time timeout 5 getent ahosts deb.debian.org",
    );
    const byAddress = await reach("1.1.1.1", 443);
    throw new Error(`${stdout}\nby address: ${byAddress}`);
  });
  for (const address of [gateway, "127.0.0.1", "10.0.2.2"])
    assert(!(await reach(address, 8400)), `${address} is walled off`);
  assert(!(await reach(gateway, port)), "this computer is walled off");
  say("a machine reaches the internet but not Freshboot");

  const before = await the(HOST);
  await crash(SERVER);
  await until("the server is back", () => systemReady(api));
  assert.equal((await the(HOST)).pid, before.pid);
  await until("the same machine is back", async () => {
    const { state, lost } = await api.machine(id);
    return state.state === "ready" && !lost;
  });
  assert.equal((await shell(api, id, "cat /tmp/typed")).stdout.trim(), text);
  say("a crash of the server keeps the machine");

  const server = await the(SERVER);
  await crash(HOST);
  await until("the host is back", async () => (await the(HOST)).pid);
  await systemReady(api);
  assert.equal((await the(SERVER)).pid, server.pid);
  await until("the machine of the old host is closed", async () =>
    ["closed", "failed"].includes(await api.state(id)),
  );
  say("a crash of the host keeps the server");

  await api.call("POST", `/tests/${(await open(api)).test}/close`);
  await until("no machine runs", async () =>
    (await programs()).every((program) => program.name !== MACHINE),
  );
  say("a closed machine is gone");

  // Stops with a machine open, then starts like after an update of QEMU.
  await open(api);
  const began = Date.now();
  await run("stop", name);
  assert.equal(await ended, 0);
  assert(Date.now() - began < 12_000, "it stops in time");
  say(`it stops in ${Date.now() - began} ms`);
  await run(
    ...["run", "--rm", "--volume", `${volume}:/data`, "--entrypoint", "sh"],
    ...[image, "-c"],
    `for f in $(find /data/systems -name saved.json); do sed -i 's/\\("qemu": *"\\)/\\1older-/I' $f; done; grep -rq older- /data/systems`,
  );
  ({ ended } = await start());
  api = await signIn("sign-in");
  const upgrade = Date.now();
  await systemReady(api);
  await open(api);
  const seconds = Math.round((Date.now() - upgrade) / 1000);
  const left = await run(
    ...["exec", name, "sh", "-c"],
    "grep -rl older- /data/systems --include=saved.json || true",
  );
  assert.equal(left, "", "the system was saved again");
  say(`with another QEMU the system is saved again, in ${seconds} s`);
} finally {
  await run("rm", "--force", name).catch(() => {});
}
await ended;
