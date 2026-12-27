// Runs everything for development: the server, the UI and a fake host. The
// server restarts on changes and the host is built again when Go code changes.
//
// FRESHBOOT_DEV_BIND lists the addresses the UI listens on, like
// "127.0.0.1,192.168.1.20". The rest only listens on this computer.
//
// Everyone is an admin. To work on sign in, set FRESHBOOT_DEV=0 and
// FRESHBOOT_DATA to an empty folder.
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import process from "node:process";
import { setTimeout as sleep } from "node:timers/promises";
import { createServer } from "vite";
import { buildHere } from "./build-go.mjs";
import { repoRoot } from "./lib/repo.mjs";

const UI_PORT = 5190;
const API_PORT = 8401;
const api = `http://127.0.0.1:${API_PORT}`;
const dataDir = process.env.FRESHBOOT_DATA ?? `${repoRoot}/.data`;
const [first = "127.0.0.1", ...others] = (
  process.env.FRESHBOOT_DEV_BIND ?? "127.0.0.1"
)
  .split(",")
  .map((address) => address.trim())
  .filter(Boolean);

let stopping = false;
const children = new Set();

function run(command, args, env = {}) {
  const child = spawn(command, args, {
    cwd: repoRoot,
    stdio: "inherit",
    env: { ...process.env, ...env },
  });
  children.add(child);
  child.on("exit", () => children.delete(child));
  return child;
}

function stop(code) {
  if (stopping) return;
  stopping = true;
  for (const child of children) child.kill("SIGTERM");
  setTimeout(() => process.exit(code), 500);
}
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.on(signal, () => stop(0));
}

const server = run(
  process.execPath,
  ["--watch", "--watch-preserve-output", "src/backend/main.ts"],
  {
    FRESHBOOT_DEV: process.env.FRESHBOOT_DEV ?? "1",
    FRESHBOOT_PORT: String(API_PORT),
    FRESHBOOT_BIND: "127.0.0.1",
    FRESHBOOT_DATA: dataDir,
  },
);
server.on("exit", () => stop(1));

process.env.FRESHBOOT_DEV_API = api;
const vite = await createServer({
  root: repoRoot,
  server: { host: first, port: UI_PORT },
});
await vite.listen();
vite.printUrls();

// Vite listens on one address, the others are passed on to it.
for (const address of others) {
  net
    .createServer((browser) => {
      const ui = net.connect(UI_PORT, first);
      browser.pipe(ui).pipe(browser);
      browser.on("error", () => ui.destroy());
      ui.on("error", () => browser.destroy());
    })
    .on("error", (error) => {
      console.error(`Could not listen on ${address}: ${error.message}`);
      stop(1);
    })
    .listen(UI_PORT, address, () =>
      console.log(`  Also on http://${address}:${UI_PORT}/`),
    );
}

let host;
function startHost() {
  try {
    const program = buildHere("freshboot-host");
    host?.kill("SIGTERM");
    host = run(program, [
      "--fake",
      `--server=${api}`,
      `--token-file=${dataDir}/keys/host-token`,
    ]);
  } catch {
    // Go already printed what is wrong. The old host goes on.
  }
}

// The token file is there once the server is up.
while (!stopping) {
  const up = await fetch(`${api}/api/v1/health`).then(
    (response) => response.ok,
    () => false,
  );
  if (up) break;
  await sleep(200);
}
if (!stopping) startHost();

let change;
fs.watch(`${repoRoot}/go`, { recursive: true }, (_, file) => {
  if (!file || file.startsWith("bin") || file.endsWith("_test.go")) return;
  clearTimeout(change);
  change = setTimeout(startHost, 300);
});
