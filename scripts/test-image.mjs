// Uses the image with one real machine, over the API. scripts/test-image.sh
// starts it with a volume that has the system test-linux.
//   node scripts/test-image.mjs <image> <volume> [port] [options for docker run]
// DOCKER=podman uses Podman. FRESHBOOT_TEST_PICTURE is the most that p95 of 10
// machines may take from the click to the first picture in a browser, in ms.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
  docker,
  HOST,
  look,
  MACHINE,
  run,
  SERVER,
  signIn,
  until,
} from "../e2e/lib/container.ts";

const [image, volume, port = "8400", ...options] = process.argv.slice(2);
assert(image && volume, "needs an image and a volume");
const url = `http://127.0.0.1:${port}`;
const name = `${volume}-app`;
const account = {
  username: "admin",
  password: randomBytes(16).toString("hex"),
};
const { programs, the, crash } = look(name);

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
  let api = await signIn(url, account, "setup");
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
  api = await signIn(url, account);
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

  const most = process.env.FRESHBOOT_TEST_PICTURE;
  if (most) {
    const { items } = await api.call("GET", "/tests");
    for (const test of items.filter(({ state }) => state !== "finished"))
      await api.call("POST", `/tests/${test.id}/close`);
    const folder = mkdtempSync(path.join(tmpdir(), "freshboot-"));
    writeFileSync(`${folder}/account`, JSON.stringify(account), {
      mode: 0o600,
    });
    const bench = spawn(
      process.execPath,
      // prettier-ignore
      ["scripts/bench/speed.mjs", "--url", url, "--account", `${folder}/account`,
        "--systems", "Test Linux", "--opens", "10", "--most", most],
      { stdio: "inherit" },
    );
    const [code] = await once(bench, "exit");
    rmSync(folder, { recursive: true });
    assert.equal(code, 0, "machines open as fast as before");
    say(`machines show their screen in under ${most} ms`);
  }
} finally {
  await run("rm", "--force", name).catch(() => {});
}
await ended;
