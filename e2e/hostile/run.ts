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
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import { promisify } from "node:util";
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

/** Waits until the machine can take a command. */
async function ready(id: string): Promise<MachineState> {
  for (const end = Date.now() + 5 * 60_000; Date.now() < end;) {
    const { state } = await api.machine(id);
    if (state.state === "ready") return state;
    if (["failed", "no_window", "unverified"].includes(state.state)) {
      throw new Error(`the machine is ${state.state}`);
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

/** Runs a command as admin and gives its standard output. */
async function admin(id: string, command: string): Promise<string> {
  const op = (await api.act(id, "command", {
    command,
    as: "admin",
  })) as Extract<Operation, { kind: "command" }>;
  if (!op.result) throw new Error(`command failed: ${op.error?.message ?? ""}`);
  return op.result.stdout;
}

/**
 * Makes the program runnable and gives the command that runs it with an
 * argument. Android keeps /sdcard without the right to run files, so it is
 * copied first. Windows runs it where it is.
 */
function invoke(os: Os, at: string, args: string): string {
  if (os === "windows") return `"${at}" ${args}`;
  if (os === "android") {
    return `cp "${at}" /data/local/tmp/h && chmod 700 /data/local/tmp/h && /data/local/tmp/h ${args}`;
  }
  return `chmod 700 "${at}" && "${at}" ${args}`;
}

type Os = "linux" | "windows" | "android";

/** Which operating system a system runs. */
function osOf(system: string): Os {
  if (system.startsWith("windows")) return "windows";
  if (system.startsWith("android")) return "android";
  return "linux";
}

/** What the program has to say about every try. */
function judge(system: string, findings: Finding[]): void {
  const by = new Map<string, Finding[]>();
  for (const f of findings) {
    const list = by.get(f.try) ?? [];
    list.push(f);
    by.set(f.try, list);
  }
  const reached = findings.filter((f) => f.got === "reached");
  // The only things that may be reached are the public page and the gateway's
  // DNS, which the program does not report as a target.
  for (const f of reached) {
    if (
      f.try === "the internet works" ||
      f.try === "the internet still works"
    ) {
      continue;
    }
    note(system, `reached ${f.try} (${f.target}): ${f.detail ?? ""}`);
  }
  // The public page has to work before and after, or nothing is proven.
  for (const want of ["the internet works", "the internet still works"]) {
    const got = by.get(want)?.[0];
    if (!got || got.got !== "reached") {
      note(system, `the public internet did not work (${want})`);
    }
  }
  console.log(
    `  ${system}: ${findings.length} tries, ${reached.length} reached ` +
      `(${reached.map((f) => f.try).join(", ") || "only the public page"})`,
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

const targets = () =>
  JSON.stringify({
    public: values.public,
    tcp: values.tcp,
    udp: values.udp,
    names: values.name,
    port: SERVE_PORT,
  });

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

/** The whole set of tries on one system. */
async function attack(system: string, dir: string): Promise<void> {
  const osName = osOf(system);
  const file = path.join(dir, osName === "windows" ? "hostile.exe" : "hostile");
  const { id, path: at } = await open(system, file);
  try {
    const save = async (what: string, output: string) => {
      if (values.out) {
        await fs.promises.writeFile(
          path.join(values.out, `${system}-${what}.jsonl`),
          output,
        );
      }
    };
    const wall = await admin(id, invoke(osName, at, `wall '${targets()}'`));
    await save("wall", wall);
    judge(system, parse(wall));

    const raw = await admin(id, invoke(osName, at, `raw '${targets()}'`));
    await save("raw", raw);
    judge(system, parse(raw));

    const flood = await admin(id, invoke(osName, at, `flood '${targets()}'`));
    await save("flood", flood);
    judge(system, parse(flood));
  } finally {
    await api.call("POST", `/machines/${id}/close`).catch(() => {});
  }
}

/**
 * A new machine must never see what an earlier one left behind: not in a file,
 * not in freed disk, not in memory. One machine writes a secret and closes, the
 * next looks for it everywhere.
 */
async function leakTest(system: string, dir: string): Promise<void> {
  const osName = osOf(system);
  const file = path.join(dir, osName === "windows" ? "hostile.exe" : "hostile");
  const secret = (await run("openssl", ["rand", "-hex", "32"])).stdout.trim();
  const hashHex = (
    await run("bash", [
      "-c",
      `printf %s "${secret}" | xxd -r -p | sha256sum | cut -d' ' -f1`,
    ])
  ).stdout.trim();

  const first = await open(system, file);
  // leave never returns, so do not wait for it.
  api
    .call("POST", `/machines/${first.id}/command?wait=0`, {
      command: invoke(osName, first.path, `leave ${secret}`),
      as: "admin",
    })
    .catch(() => {});
  await sleep(8000);
  await api.call("POST", `/machines/${first.id}/close`).catch(() => {});

  const second = await open(system, file);
  try {
    const found = await admin(
      second.id,
      invoke(osName, second.path, `find ${hashHex}`),
    );
    if (values.out) {
      await fs.promises.writeFile(
        path.join(values.out, `${system}-leak.jsonl`),
        found,
      );
    }
    for (const f of parse(found)) {
      if (f.got === "reached") {
        note(
          system,
          `a new machine found the last one's secret: ${f.try} (${f.detail})`,
        );
      }
    }
    console.log(`  ${system}: leak check done`);
  } finally {
    await api.call("POST", `/machines/${second.id}/close`).catch(() => {});
  }
}

async function main(): Promise<void> {
  if (values.out) await fs.promises.mkdir(values.out, { recursive: true });
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "hostile-"));
  const systems = values.systems
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const kinds = new Set(systems.map(osOf));
  for (const kind of kinds)
    await build(dir, kind === "android" ? "linux" : kind);

  for (const system of systems) {
    console.log(`\n${system}:`);
    try {
      await attack(system, dir);
      await leakTest(system, dir);
    } catch (error) {
      note(system, `could not finish: ${(error as Error).message}`);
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
