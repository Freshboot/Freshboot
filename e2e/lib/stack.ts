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
  startHost(): Promise<void>;
  stopHost(): Promise<void>;
}

async function openStack(dataDir: string): Promise<Stack> {
  const server = await startServer({
    port: 0,
    bind: "127.0.0.1",
    dataDir,
    trustProxy: [],
    dev: true,
  });
  const url = `http://127.0.0.1:${server.port}`;
  let host: ChildProcess | undefined;
  return {
    server,
    url,
    async startHost() {
      const connected = once(server.services.hosts.news, "connected");
      host = spawn(
        path.join(root, "go/bin/freshboot-host"),
        [
          "--fake",
          `--server=${url}`,
          `--token-file=${path.join(dataDir, "keys/host-token")}`,
        ],
        { stdio: "inherit" },
      );
      const failed = once(host, "exit").then(() => {
        throw new Error("the fake host stopped, run npm run build:go first");
      });
      failed.catch(() => {});
      await Promise.race([connected, failed]);
    },
    async stopHost() {
      if (!host || host.exitCode !== null || host.signalCode) return;
      const ended = once(host, "exit");
      host.kill();
      await ended;
    },
  };
}

/** Playwright's test with a fresh stack that has a host connected. */
export const test = base.extend<{ stack: Stack }>({
  // eslint-disable-next-line no-empty-pattern
  stack: async ({}, use) => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "freshboot-e2e-"));
    const stack = await openStack(dataDir);
    try {
      await stack.startHost();
      await use(stack);
    } finally {
      await stack.stopHost();
      await stack.server.close();
      fs.rmSync(dataDir, { recursive: true });
    }
  },
  baseURL: async ({ stack }, use) => use(stack.url),
});

export { expect } from "@playwright/test";
