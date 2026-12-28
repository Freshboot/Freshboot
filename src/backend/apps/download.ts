/** Fetching a link: what is behind it, and saving it when it is a file. */
import { createHash } from "node:crypto";
import fs from "node:fs";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { Problem } from "../http/errors.ts";
import {
  safeFetch,
  type Fetched,
  type FetchOptions,
} from "../http/safe-fetch.ts";

/** A whole download ends after this long. A stall ends it much earlier. */
const TOTAL_MS = 2 * 60 * 60_000;

/** A file name that is safe to keep and to give to a machine. */
export function safeName(name: string | null | undefined): string | null {
  const plain = name
    // Control characters and path parts become an underscore.
    // eslint-disable-next-line no-control-regex
    ?.replace(/[\u0000-\u001f\u007f-\u009f/\\]+/g, "_")
    // Characters that reorder what is shown are dropped, so a name can't fake
    // its extension with a right to left override.
    .replace(
      /[\u061c\u200b-\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069\ufeff]/g,
      "",
    )
    .trim()
    .slice(-200);
  return plain && plain !== "." && plain !== ".." ? plain : null;
}

/** The name the server suggests in Content-Disposition. */
function dispositionName(header: string): string | null {
  const encoded = /filename\*\s*=\s*utf-8''([^;]+)/i.exec(header)?.[1];
  if (encoded) {
    try {
      return safeName(decodeURIComponent(encoded.trim()));
    } catch {
      // The plain one then.
    }
  }
  const plain = /filename\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^;]+))/i.exec(header);
  return safeName(plain?.[1]?.replace(/\\(.)/g, "$1") ?? plain?.[2]);
}

export function nameOf({ url, headers }: Fetched): string {
  const suggested = dispositionName(headers["content-disposition"] ?? "");
  if (suggested) return suggested;
  const last = url.pathname.split("/").filter(Boolean).at(-1) ?? "";
  try {
    return safeName(decodeURIComponent(last)) ?? "download";
  } catch {
    return safeName(last) ?? "download";
  }
}

export function lengthOf({ headers }: Fetched): number | null {
  const length = Number(headers["content-length"]);
  return Number.isSafeInteger(length) && length >= 0 ? length : null;
}

/** The first bytes of an answer, which stay in it. */
async function peek(answer: Fetched): Promise<Buffer> {
  const { body } = answer;
  for (;;) {
    const part = body.read() as Buffer | null;
    if (part) {
      body.unshift(part);
      return part.subarray(0, 512);
    }
    if (body.readableEnded || body.destroyed) return Buffer.alloc(0);
    await new Promise<void>((resolve) => {
      const done = () => {
        body.off("readable", done).off("end", done).off("close", done);
        resolve();
      };
      body.on("readable", done).on("end", done).on("close", done);
    });
  }
}

export type Looked =
  { kind: "web" } | { kind: "file"; answer: Fetched; signal: AbortSignal };

/**
 * Asks a link and tells by the answer whether it is a web page or a file. For
 * a file the answer is still open.
 */
export async function lookAt(url: URL, options: FetchOptions): Promise<Looked> {
  const signal = AbortSignal.timeout(TOTAL_MS);
  const answer = await safeFetch(url, { ...options, signal });
  const { status, headers, body } = answer;
  const attachment = /^\s*attachment/i.test(
    headers["content-disposition"] ?? "",
  );
  const type = headers["content-type"]?.split(";")[0]?.trim().toLowerCase();
  const html = type === "text/html" || type === "application/xhtml+xml";
  // A page behind a sign in is still a page a person can open.
  if ((status === 401 || status === 403) && html) {
    body.destroy();
    return { kind: "web" };
  }
  if (status !== 200) {
    body.destroy();
    throw new Problem(
      "bad_request",
      `The link answers ${status} ${body.statusMessage ?? ""}`.trim(),
    );
  }
  if (!attachment) {
    const start = (await peek(answer)).toString("latin1").trimStart();
    const looksHtml = /^(\uFEFF|ï»¿)?\s*<(!doctype html|html|head)[\s>]/i.test(
      start,
    );
    // Servers get the type wrong both ways, so a page must also look like text.
    const binary = ["MZ", "PK\u0003\u0004", "!<arch>"].some((magic) =>
      start.startsWith(magic),
    );
    if (looksHtml || (html && !binary)) {
      body.destroy();
      return { kind: "web" };
    }
  }
  return { kind: "file", answer, signal };
}

export interface Saved {
  size: number;
  sha256: string;
}

/**
 * Writes the body of an answer to a file. `room` is asked as it grows and
 * throws when it is too much.
 */
export async function save(
  answer: Fetched,
  to: string,
  signal: AbortSignal,
  room: (bytes: number) => void,
  progress: (bytes: number) => void = () => {},
): Promise<Saved> {
  const expected = lengthOf(answer);
  const hash = createHash("sha256");
  let size = 0;
  let checked = 0;
  const watch = new Transform({
    transform(part: Buffer, _, done) {
      size += part.length;
      hash.update(part);
      try {
        // Asking costs a query, so not for every piece.
        if (size > checked) {
          checked = size + 4 * 1024 * 1024;
          room(size);
        }
        progress(size);
        done(null, part);
      } catch (error) {
        done(error as Error);
      }
    },
  });
  try {
    room(expected ?? 0);
    checked = expected ?? 0;
    await pipeline(
      answer.body,
      watch,
      fs.createWriteStream(to, { mode: 0o600, flush: true }),
      { signal },
    );
    if (expected !== null && size !== expected) throw new Error("cut");
  } catch (error) {
    fs.rmSync(to, { force: true });
    answer.body.destroy();
    if (error instanceof Problem) throw error;
    throw new Problem(
      "bad_request",
      signal.aborted
        ? "The download took too long"
        : "The download stopped before it was complete",
    );
  }
  return { size, sha256: hash.digest("hex") };
}
