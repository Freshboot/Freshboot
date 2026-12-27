import fs from "node:fs";
import v8 from "node:v8";
import vm from "node:vm";
import { client } from "./lib/client.ts";
import { expect, test } from "./lib/stack.ts";

/** Set FRESHBOOT_STRESS_SECONDS=300 for the long run before a release. */
const seconds = Number(process.env.FRESHBOOT_STRESS_SECONDS ?? 10);
const MACHINES = 30;
const SAMPLES = 20;

v8.setFlagsFromString("--expose-gc");
const collectGarbage = vm.runInNewContext("gc") as () => void;
const megabytes = (bytes: number) => Math.round(bytes / 1024 / 1024);
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

function memoryOf(pid: number) {
  const status = fs.readFileSync(`/proc/${pid}/status`, "utf8");
  return Number(/VmRSS:\s+(\d+)/.exec(status)?.[1]) * 1024;
}

/** Memory of the server with all viewers, and of the host programs. */
function measure(hosts: number[]) {
  collectGarbage();
  const { heapUsed, external } = process.memoryUsage();
  return {
    server: megabytes(heapUsed + external),
    host: megabytes(hosts.reduce((sum, pid) => sum + memoryOf(pid), 0)),
  };
}

test("thirty watched machines use steady memory", async ({ stack }) => {
  test.skip(process.platform !== "linux", "It reads /proc");
  test.setTimeout((seconds + 60) * 1000);
  const api = client(stack.url);
  // One fake host has no room for all of them.
  await stack.addHost("Second");
  await api.call("PATCH", "/settings", { "machines.perPerson": MACHINES });
  const { id, machines } = await api.open({
    name: "Stress",
    // This is about screens and connections, not about filming them.
    record: false,
    systems: Array.from({ length: MACHINES }, () => ({ system: "debian-13" })),
  });
  const pictures = new Map<string, number>();
  const screens = await Promise.all(
    machines.map(async ({ id }) => {
      await expect.poll(() => api.state(id)).toBe("ready");
      const screen = await api.watch(id, ({ type }) => {
        if (type === "tiles") pictures.set(id, (pictures.get(id) ?? 0) + 1);
      });
      screen.send({ type: "wantControl", take: true });
      return screen;
    }),
  );

  const samples: ReturnType<typeof measure>[] = [];
  for (let sample = 0; sample < SAMPLES; sample += 1) {
    const until = Date.now() + (seconds * 1000) / SAMPLES;
    while (Date.now() < until) {
      const x = Math.floor(Math.random() * 1000);
      for (const { send } of screens) {
        send({ type: "pointer", x, y: 300, buttons: x % 2 });
      }
      await sleep(100);
    }
    const some = machines[sample % MACHINES]?.id ?? "";
    await api.act(some, "command", { command: "ls" });
    await api.act(some, "screenshot");
    samples.push(measure(stack.hostPids()));
  }
  console.log(`${seconds} s, MB: ${JSON.stringify(samples)}`);

  expect(screens.every(({ socket }) => socket.readyState === 1)).toBe(true);
  // Every one of them kept getting pictures.
  expect(pictures.size).toBe(MACHINES);
  expect(Math.min(...pictures.values())).toBeGreaterThan(seconds);
  for (const part of ["server", "host"] as const) {
    const average = (from: number, to: number) =>
      samples.slice(from, to).reduce((sum, one) => sum + one[part], 0) /
      (to - from);
    const [middle, end] = [
      average(SAMPLES / 4, SAMPLES / 2),
      average((SAMPLES * 3) / 4, SAMPLES),
    ];
    expect(end, `${part} grew`).toBeLessThan(middle * 1.25);
  }
  await api.call("POST", `/tests/${id}/close`);
  await expect
    .poll(
      async () =>
        (await api.call<{ state: string }>("GET", `/tests/${id}`)).state,
    )
    .toBe("finished");
});
