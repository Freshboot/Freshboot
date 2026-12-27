import { spawn } from "node:child_process";
import { Problem } from "../http/errors.ts";
import { log } from "../log.ts";

const TIMEOUT_MS = 2 * 60_000;

/**
 * Copies a part of a recording into a new MP4 without encoding it again. It
 * begins at the key frame before `from` and tells players to start there.
 */
export function cutClip(
  ffmpeg: string,
  input: string,
  output: string,
  from: number,
  to: number,
): Promise<void> {
  const child = spawn(
    ffmpeg,
    [
      ["-nostdin", "-loglevel", "error"],
      // Only files, and only this kind of them.
      ["-protocol_whitelist", "file", "-f", "mov"],
      ["-ss", from.toFixed(3), "-i", input, "-t", (to - from).toFixed(3)],
      ["-map", "0", "-c", "copy", "-movflags", "+faststart"],
      ["-f", "mp4", output],
    ].flat(),
    { stdio: ["ignore", "ignore", "pipe"], timeout: TIMEOUT_MS },
  );
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  let said = "";
  child.stderr.on("data", (part: Buffer) => {
    said = (said + part.toString()).slice(-2000);
  });
  child.on("error", (error: NodeJS.ErrnoException) => {
    reject(
      error.code === "ENOENT"
        ? new Problem("not_supported", "This server can't cut clips")
        : error,
    );
  });
  child.on("close", (code) => {
    if (code === 0) return resolve();
    log.warn("a clip was not cut", { code, said });
    reject(new Problem("internal", "The clip could not be cut"));
  });
  return promise;
}
