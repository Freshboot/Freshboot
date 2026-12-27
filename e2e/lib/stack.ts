import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test as base } from "@playwright/test";
import { startServer, type RunningServer } from "../../src/backend/server.ts";

const root = path.resolve(import.meta.dirname, "../..");

/** The real server in this process with the real fake host program. */
export interface Stack {
  server: RunningServer;
  url: string;
  /** Starts it again on the same data, and waits for the host. */
  restartServer(): Promise<void>;
  startHost(): Promise<void>;
  /** Without a signal it ends in order, SIGKILL is a crash. */
  stopHost(signal?: "SIGKILL"): Promise<void>;
  close(): Promise<void>;
  /** Lets one more fake host join, with the code of a new join or a given one. */
  addHost(name: string, code?: string): Promise<void>;
  /** The processes of all hosts that run. */
  hostPids(): number[];
}

/** `dev` false means real accounts and sign in. */
async function openStack(
  dataDir: string,
  dev: boolean,
  githubApi: string,
  emptyHost: boolean,
  builtinHost: boolean,
): Promise<Stack> {
  const start = (port: number) =>
    startServer({
      port,
      bind: "127.0.0.1",
      dataDir,
      trustProxy: [],
      dev,
      builtinHost,
      image: "freshboot:test",
      githubApi,
      ui: path.join(root, "e2e/.run/ui"),
    });
  const server = await start(0);
  const url = `http://127.0.0.1:${server.port}`;
  let host: ChildProcess | undefined;
  const others: ChildProcess[] = [];
  // The first host keeps its files, so it finds them again after a crash.
  const run = async (args: string[], env?: Record<string, string>) => {
    const connected = once(stack.server.services.hosts.news, "settled");
    const program = spawn(
      path.join(root, "go/bin/freshboot-host"),
      [
        "--fake",
        ...(emptyHost ? ["--fake-empty"] : []),
        `--server=${url}`,
        ...args,
      ],
      { stdio: "inherit", env: { ...process.env, ...env } },
    );
    const failed = once(program, "exit").then(() => {
      throw new Error("the fake host stopped, run npm run build:go first");
    });
    failed.catch(() => {});
    await Promise.race([connected, failed]);
    return program;
  };
  const isRunning = (program: ChildProcess) =>
    program.exitCode === null && program.signalCode === null;
  const end = async (program: ChildProcess, signal?: "SIGKILL") => {
    if (!isRunning(program)) return;
    const ended = once(program, "exit");
    program.kill(signal);
    await ended;
  };
  const stack: Stack = {
    server,
    url,
    async restartServer() {
      await stack.server.close();
      stack.server = await start(server.port);
      await once(stack.server.services.hosts.news, "settled");
    },
    async startHost() {
      host = await run([
        `--token-file=${path.join(dataDir, "keys/host-token")}`,
        `--data=${path.join(dataDir, "fake-host")}`,
      ]);
    },
    async addHost(name, code) {
      const { joins } = stack.server.services;
      const data = path.join(dataDir, `fake-host-${others.length + 1}`);
      const args = ["--allow-http", `--data=${data}`];
      others.push(
        await run(args, {
          FRESHBOOT_JOIN_CODE: code ?? joins.create(name, url).code,
        }),
      );
    },
    async stopHost(signal) {
      if (host) await end(host, signal);
    },
    async close() {
      await Promise.all([host, ...others].map((one) => one && end(one)));
      await stack.server.close();
    },
    hostPids: () =>
      [host, ...others]
        .filter((one) => one && isRunning(one))
        .map((one) => one?.pid ?? 0),
  };
  return stack;
}

/** Playwright's test with a fresh stack that has a host connected. */
export const test = base.extend<{
  stack: Stack;
  dev: boolean;
  githubApi: string;
  emptyHost: boolean;
  builtinHost: boolean;
}>({
  // Set with test.use({ dev: false }) to sign in for real.
  dev: [true, { option: true }],
  // Nothing listens there, so no test ever asks the real GitHub.
  githubApi: ["http://127.0.0.1:9", { option: true }],
  // Nothing is built yet, and a build takes 20 seconds.
  emptyHost: [false, { option: true }],
  // False is a server that runs no machines itself.
  builtinHost: [true, { option: true }],
  stack: async ({ dev, githubApi, emptyHost, builtinHost }, use) => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "freshboot-e2e-"));
    const stack = await openStack(
      dataDir,
      dev,
      githubApi,
      emptyHost,
      builtinHost,
    );
    try {
      if (builtinHost) await stack.startHost();
      await use(stack);
    } finally {
      await stack.close();
      fs.rmSync(dataDir, { recursive: true });
    }
  },
  baseURL: async ({ stack }, use) => use(stack.url),
});

export { expect } from "@playwright/test";
