/** Reads one file in its own thread, see index.ts. */
import fs from "node:fs";
import { parentPort, workerData } from "node:worker_threads";
import { detect } from "./detect.ts";
import { fileSource, type Found } from "./source.ts";

export type FromWorker =
  | { type: "part"; found: Found }
  | { type: "done"; found: Found }
  | { type: "broken" };

const post = (message: FromWorker) => parentPort?.postMessage(message);
const { path, name } = workerData as { path: string; name: string };

const fd = fs.openSync(path, "r");
try {
  const found = await detect(fileSource(fd), name, (part) =>
    post({ type: "part", found: part }),
  );
  post({ type: "done", found });
} catch {
  // Whatever went wrong, it is the file's fault as far as anybody can tell.
  post({ type: "broken" });
} finally {
  fs.closeSync(fd);
}
