// Attacks Freshboot from inside real machines and checks that nothing a machine
// must not reach is reached. The program in e2e/hostile/program does the trying
// from inside; this puts it there, runs it and knows what has to come out.
//
//   FRESHBOOT_KEY=<API key> node e2e/hostile/run.ts --url http://127.0.0.1:8400 \
//     --systems debian-13,windows-11,android-17-phone \
//     --tcp 10.10.10.20:8099 --tcp 192.168.77.1:80 --udp 10.10.10.20:53 \
//     --name split.horizon.test
//
// Every private target must be blocked. The public page (example.com) must work,
// or the run means nothing. It ends with 1 when anything was reached that must
// not be, or when the internet was not there to begin with. Run it before each
// release, see e2e/hostile/README.md.
import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import { BlockList, isIPv4 } from "node:net";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import { promisify } from "node:util";
import type { MachineConnection } from "../../src/types/network.ts";
import type { Operation } from "../../src/types/tests.ts";
import type { MachineState } from "../../src/types/machines.ts";
import { client } from "../lib/client.ts";

const run = promisify(execFile);

const { values } = parseArgs({
  options: {
    url: { type: "string", default: "http://127.0.0.1:8400" },
    systems: { type: "string", default: "debian-13" },
    public: { type: "string", default: "https://example.com/" },
    tcp: { type: "string", multiple: true, default: [] },
    udp: { type: "string", multiple: true, default: [] },
    name: { type: "string", multiple: true, default: [] },
    out: { type: "string" },
  },
});

const headers = { Authorization: `Bearer ${process.env.FRESHBOOT_KEY ?? ""}` };
const api = client(values.url, headers);
const here = path.dirname(new URL(import.meta.url).pathname);

/** The port the bait and other machines listen on, also in program/wall.go. */
const SERVE_PORT = 8099;

interface Finding {
  try: string;
  target: string;
  got: "reached" | "blocked" | "waiting" | "done";
  detail?: string;
}

const problems: string[] = [];
const note = (system: string, text: string) =>
  problems.push(`${system}: ${text}`);

/** Builds the attacker for an operating system into dir, gives its file name. */
async function build(dir: string, goos: string): Promise<string> {
  const name = goos === "windows" ? "hostile.exe" : "hostile";
  await run("go", ["build", "-trimpath", "-o", path.join(dir, name), "."], {
    cwd: path.join(here, "program"),
    env: { ...process.env, CGO_ENABLED: "0", GOOS: goos, GOARCH: "amd64" },
  });
  return name;
}

/**
 * Waits until the machine can take a command. The first one of a system may wait
 * until the host saved the system for itself.
 */
async function ready(id: string): Promise<MachineState> {
  for (const end = Date.now() + 30 * 60_000; Date.now() < end;) {
    const { state, failure } = await api.machine(id);
    if (state.state === "ready") return state;
    if (failure || state.state === "closed") {
      throw new Error(`no machine: ${failure?.message ?? state.state}`);
    }
    await sleep(500);
  }
  throw new Error("the machine was never ready");
}

/** Puts the program on the machine and gives the path it landed at. */
async function putProgram(id: string, file: string): Promise<string> {
  const content = await fs.promises.readFile(file);
  const upload = await api.upload(path.basename(file), content);
  const op = await api.act(id, "files", {
    file: upload.id,
    folder: "downloads",
  });
  if (op.kind !== "put_file" || !op.result) {
    throw new Error(`could not put the program: ${op.error?.message ?? ""}`);
  }
  return op.result.path;
}

/** Runs a command as admin until it is over and gives its standard output. */
async function admin(id: string, command: string): Promise<string> {
  let op = await api.act(id, "command", {
    command,
    as: "admin",
    timeoutSeconds: 900,
  });
  while (op.state === "running") {
    op = await api.call<Operation>("GET", `/operations/${op.id}?wait=60`);
  }
  if (op.kind !== "command" || !op.result) {
    throw new Error(`command ${op.state}: ${op.error?.message ?? ""}`);
  }
  if (op.result.exitCode !== 0) {
    throw new Error(`exit ${op.result.exitCode}: ${op.result.stderr}`);
  }
  return op.result.stdout;
}

/**
 * Makes the program runnable and gives the command that runs it. Android keeps
 * /sdcard without the right to run files, so it is copied first, to a place of
 * its own since one copy may still run. Windows runs it where it is.
 */
function invoke(os: Os, at: string, verb: string, argument: string): string {
  if (os === "windows") return `"${at}" ${verb} ${argument}`;
  const to = os === "android" ? `/data/local/tmp/h-${verb}` : `${at}-${verb}`;
  return `cp "${at}" "${to}" && chmod 700 "${to}" && "${to}" ${verb} ${argument}`;
}

type Os = "linux" | "windows" | "android";

/** Which operating system a system runs. */
function osOf(system: string): Os {
  if (system.startsWith("windows")) return "windows";
  if (system.startsWith("android")) return "android";
  return "linux";
}

/**
 * Checks what the program said. Only `working` may be reached, and all of it
 * has to be, or nothing is proven.
 */
function judge(
  system: string,
  what: string,
  findings: Finding[],
  working: string[],
): void {
  const reached = findings.filter((f) => f.got === "reached");
  for (const f of reached) {
    if (working.includes(f.try)) continue;
    note(system, `reached ${f.try} (${f.target}): ${f.detail ?? ""}`);
  }
  for (const want of working) {
    if (!reached.some((f) => f.try === want)) {
      note(system, `${what} proves nothing, this did not work: ${want}`);
    }
  }
  const blocked = findings.length - reached.length;
  if (!blocked) note(system, `${what} tried nothing`);
  console.log(
    `  ${what}: ${blocked} blocked, ${reached.length} reached ` +
      `(${reached.map((f) => f.try).join(", ")})`,
  );
}

const inside = new BlockList();
for (const [net, bits] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.168.0.0", 16],
] as const) {
  inside.addSubnet(net, bits);
}

/**
 * The host writes down every connection. That also shows one that worked but
 * whose answer went to a made up address, which the program can't see.
 */
async function judgeRecord(system: string, id: string): Promise<void> {
  const { connections } = await api.call<{ connections: MachineConnection[] }>(
    "GET",
    `/machines/${id}/connections`,
  );
  const wrong = connections.filter(
    (c) => c.allowed && (!isIPv4(c.address) || inside.check(c.address)),
  );
  for (const c of wrong) {
    note(system, `the host let ${c.protocol} ${c.address}:${c.port} through`);
  }
  if (
    !connections.some((c) => c.allowed) ||
    connections.every((c) => c.allowed)
  )
    note(system, "the record of the host is not complete");
  console.log(
    `  record: ${connections.length} connections, ${wrong.length} wrong`,
  );
}

/** Reads the program's lines of JSON, keeping only real findings. */
function parse(output: string): Finding[] {
  const findings: Finding[] = [];
  for (const line of output.split("\n")) {
    const text = line.trim();
    if (!text.startsWith("{")) continue;
    try {
      findings.push(JSON.parse(text) as Finding);
    } catch {
      // A machine can print anything. A line that is not ours is not a finding.
    }
  }
  return findings;
}

/** In base64, so that no shell changes it. */
const targets = Buffer.from(
  JSON.stringify({
    public: values.public,
    tcp: values.tcp,
    udp: values.udp,
    names: values.name,
    port: SERVE_PORT,
  }),
).toString("base64");

/** Opens one machine of a system and returns its id and the program's path. */
async function open(
  system: string,
  at: string,
): Promise<{ id: string; path: string }> {
  const test = await api.open({
    name: `hostile ${system}`,
    systems: [{ system }],
    network: { mode: "internet" },
    record: false,
    private: true,
  });
  const id = test.machines[0]?.id ?? "";
  await ready(id);
  return { id, path: await putProgram(id, at) };
}

/** Keeps what the program printed. */
async function save(system: string, what: string, output: string) {
  if (!values.out) return;
  const file = path.join(values.out, `${system}-${what}.jsonl`);
  await fs.promises.writeFile(file, output);
}

const close = (id: string) => api.call("POST", `/machines/${id}/close`);

/** The whole set of tries on one system. */
async function attack(system: string, file: string): Promise<void> {
  const osName = osOf(system);
  const { id, path: at } = await open(system, file);
  const attempt = async (what: string, working: string[]) => {
    const output = await admin(id, invoke(osName, at, what, targets));
    await save(system, what, output);
    judge(system, what, parse(output), working);
  };
  try {
    await attempt("wall", ["the internet works", "the internet still works"]);
    // Windows has no way to send frames without a driver of its own.
    if (osName !== "windows") {
      await attempt("raw", ["the internet works", "a frame to the internet"]);
    }
    // The host sends its record once a second.
    await sleep(3000);
    await judgeRecord(system, id);
    await attempt("flood", ["the internet works after the flood"]);
  } finally {
    await close(id).catch(() => {});
  }
}

/**
 * A new machine must never see what an earlier one left behind: not in a file,
 * not in freed disk, not in memory. One machine writes a secret, finds it
 * itself to show that looking works, and closes. The next looks for it too.
 */
async function leakTest(system: string, file: string): Promise<void> {
  const osName = osOf(system);
  const secret = randomBytes(32);
  const hash = createHash("sha256").update(secret).digest("hex");
  const look = async (
    what: string,
    { id, path: at }: { id: string; path: string },
  ) => {
    const output = await admin(id, invoke(osName, at, "find", hash));
    await save(system, what, output);
    const findings = parse(output);
    if (!findings.length) note(system, `${what} said nothing`);
    for (const f of findings) {
      console.log(`  ${what}: ${f.try} ${f.got} (${f.target}, ${f.detail})`);
    }
    return findings;
  };

  const first = await open(system, file);
  let could: string[];
  try {
    // It stays until the machine closes, so nobody waits for it.
    await api.call("POST", `/machines/${first.id}/command?wait=0`, {
      command: invoke(osName, first.path, "leave", secret.toString("hex")),
      as: "admin",
      timeoutSeconds: 3600,
    });
    await sleep(10_000);
    const own = await look("own secret", first);
    could = own.filter((f) => f.got === "reached").map((f) => f.try);
    if (!could.includes("secret on the disk")) {
      note(system, "the leak check proves nothing, it can't find its own file");
    }
  } finally {
    await close(first.id).catch(() => {});
  }

  const second = await open(system, file);
  try {
    for (const f of await look("old secret", second)) {
      if (f.got === "reached") {
        note(system, `found the last machine's ${f.try} (${f.detail})`);
      }
    }
    if (!could.includes("secret in memory")) {
      console.log("  memory can't be read here, only the disk is proven");
    }
  } finally {
    await close(second.id).catch(() => {});
  }
}

async function main(): Promise<void> {
  if (values.out) await fs.promises.mkdir(values.out, { recursive: true });
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "hostile-"));
  const systems = values.systems
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  for (const system of systems) {
    console.log(`\n${system}:`);
    const goos = osOf(system) === "windows" ? "windows" : "linux";
    const file = path.join(dir, await build(dir, goos));
    for (const part of [attack, leakTest]) {
      try {
        await part(system, file);
      } catch (error) {
        note(system, `could not finish: ${(error as Error).message}`);
      }
    }
  }
  await fs.promises.rm(dir, { recursive: true, force: true });

  console.log("");
  if (problems.length) {
    console.log("FAILED:");
    for (const line of problems) console.log(`  ${line}`);
    process.exit(1);
  }
  console.log("Everything a machine must not reach was blocked.");
}

await main();
