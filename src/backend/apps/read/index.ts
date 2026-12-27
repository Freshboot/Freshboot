/**
 * Reads an uploaded or downloaded file. The readers run in a worker thread with
 * a memory and time limit, so a hostile file cannot stop the server.
 */
import { Worker } from "node:worker_threads";
import type { Found } from "./source.ts";
import type { FromWorker } from "./worker.ts";

export type { Icon } from "./source.ts";

export interface ReadResult {
  /** What was read. After a failure, what was known by then, or nothing. */
  found: Found | null;
  /** Why it is not all of it. */
  failed: "broken" | "slow" | null;
}

const TIME_LIMIT_MS = 60_000;
const AT_ONCE = 2;

const script = new URL(
  import.meta.url.endsWith(".ts") ? "./worker.ts" : "./worker.js",
  import.meta.url,
);

let running = 0;
const waiting: (() => void)[] = [];

function run(path: string, name: string, limitMs: number): Promise<ReadResult> {
  return new Promise((resolve) => {
    let found: Found | null = null;
    const worker = new Worker(script, {
      workerData: { path, name },
      resourceLimits: { maxOldGenerationSizeMb: 512, stackSizeMb: 8 },
    });
    let ended = false;
    const end = (failed: ReadResult["failed"]) => {
      if (ended) return;
      ended = true;
      clearTimeout(timer);
      void worker.terminate();
      resolve({ found: found && restored(found), failed });
    };
    const timer = setTimeout(() => end("slow"), limitMs);
    worker.on("message", (message: FromWorker) => {
      if (message.type === "broken") return end("broken");
      found = message.found;
      if (message.type === "done") end(null);
    });
    // Running out of memory lands here.
    worker.on("error", () => end("broken"));
    worker.on("exit", () => end("broken"));
  });
}

/** A Buffer comes out of another thread as plain bytes. */
const restored = (found: Found): Found =>
  found.icon
    ? {
        ...found,
        icon: { ...found.icon, data: Buffer.from(found.icon.data) },
      }
    : found;

export async function readFile(
  path: string,
  name: string,
  limitMs: number = TIME_LIMIT_MS,
): Promise<ReadResult> {
  // A finishing read hands its place to the next one, so the count stays.
  if (running >= AT_ONCE) {
    await new Promise<void>((next) => waiting.push(next));
  } else running++;
  try {
    return await run(path, name, limitMs);
  } finally {
    const next = waiting.shift();
    if (next) next();
    else running--;
  }
}
