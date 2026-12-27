/** Asking the API of a server with releases. */
import type http from "node:http";
import { z } from "zod";
import { Problem } from "../../http/errors.ts";
import { safeFetch } from "../../http/safe-fetch.ts";
import { providerNames, type Ask, type ProviderKind } from "./types.ts";

const MAX_ANSWER = 8 * 1024 * 1024;
/** When a server says to wait but not how long. */
const PAUSE_MS = 15 * 60_000;
/** With fewer requests left than this we wait for new ones. */
const SPARE_REQUESTS = 5;

/** The server said to wait. */
export class RateLimited extends Problem {
  readonly until: number;

  constructor(message: string, until: number) {
    super("too_many_requests", message);
    this.until = until;
  }
}

export interface Answer {
  status: number;
  /** Null when the status is not 200. */
  json: unknown;
  headers: http.IncomingHttpHeaders;
  /** Where the answer came from, after redirects. */
  url: URL;
  validator: string | null;
  pauseUntil: number | null;
}

const header = (headers: http.IncomingHttpHeaders, ...names: string[]) => {
  for (const name of names) {
    const value = headers[name];
    if (typeof value === "string") return value;
  }
  return undefined;
};

/** How many requests are left and when there are new ones. */
function limitOf(headers: http.IncomingHttpHeaders) {
  // Forgejo writes "baseline";r=1999;t=600
  const combined = header(headers, "ratelimit");
  const left = Number(
    header(headers, "x-ratelimit-remaining", "ratelimit-remaining") ??
      combined?.match(/\br=(\d+)/)?.[1],
  );
  const epoch = Number(header(headers, "x-ratelimit-reset", "ratelimit-reset"));
  const retry = Number(
    header(headers, "retry-after") ?? combined?.match(/\bt=(\d+)/)?.[1],
  );
  const after = retry >= 0 ? Date.now() + retry * 1000 : null;
  const until = after ?? (epoch > 0 ? epoch * 1000 : null);
  return { left: Number.isFinite(left) ? left : null, until };
}

async function body(answer: http.IncomingMessage): Promise<unknown> {
  const parts: Buffer[] = [];
  let bytes = 0;
  for await (const part of answer) {
    bytes += (part as Buffer).length;
    if (bytes > MAX_ANSWER) throw new Error("too long");
    parts.push(part as Buffer);
  }
  return JSON.parse(Buffer.concat(parts).toString("utf8")) as unknown;
}

export async function askApi(
  kind: ProviderKind,
  url: string,
  ask: Ask,
  headers: Record<string, string>,
  validator: string | null = null,
): Promise<Answer> {
  const name = providerNames[kind];
  const conditional: Record<string, string> =
    validator === null
      ? {}
      : validator.startsWith("m:")
        ? { "If-Modified-Since": validator.slice(2) }
        : { "If-None-Match": validator.slice(2) };
  const fetched = await safeFetch(new URL(url), {
    allow: ask.allow,
    own: ask.own,
    ...(ask.resolve && { resolve: ask.resolve }),
    signal: AbortSignal.timeout(30_000),
    headers: { ...headers, ...conditional },
  });
  const { status, body: stream } = fetched;
  const limit = limitOf(fetched.headers);
  if (
    status === 429 ||
    (status === 403 &&
      (fetched.headers["retry-after"] !== undefined || limit.left === 0))
  ) {
    stream.destroy();
    throw new RateLimited(
      ask.token
        ? `${name} says to wait a while`
        : `${name} says to wait a while. A token raises the limit`,
      limit.until ?? Date.now() + PAUSE_MS,
    );
  }
  if (status === 401) {
    stream.destroy();
    throw new Problem(
      "bad_request",
      ask.token
        ? `${name} did not take your token`
        : `${name} wants a token for this`,
    );
  }
  const pauseUntil =
    limit.left !== null && limit.left < SPARE_REQUESTS ? limit.until : null;
  const { etag } = fetched.headers;
  const modified = fetched.headers["last-modified"];
  const answer = {
    status,
    headers: fetched.headers,
    url: fetched.url,
    validator: etag ? `e:${etag}` : modified ? `m:${modified}` : null,
    pauseUntil,
  };
  if (status !== 200) {
    stream.destroy();
    return { ...answer, json: null };
  }
  try {
    return { ...answer, json: await body(stream) };
  } catch {
    stream.destroy();
    throw new Problem("bad_request", `${name} gave an answer we can't read`);
  }
}

export function read<T>(
  kind: ProviderKind,
  type: z.ZodType<T>,
  json: unknown,
): T {
  const parsed = type.safeParse(json);
  if (!parsed.success) {
    throw new Problem(
      "bad_request",
      `${providerNames[kind]} gave an answer we can't read`,
    );
  }
  return parsed.data;
}

/** A status that is not 200 as words. */
export function failed(kind: ProviderKind, status: number): Problem {
  const name = providerNames[kind];
  if (status === 404 || status === 403) {
    return new Problem(
      "not_found",
      `${name} has no such repo or release. For a private repo, give a token`,
    );
  }
  return new Problem("bad_request", `${name} answers ${status}`);
}

export const WebUrl = z.url({ protocol: /^https?$/ }).max(2000);
/** A time as a server writes it, or null. */
export const When = z
  .string()
  .max(40)
  .nullish()
  .transform((text) => {
    const time = text ? Date.parse(text) : NaN;
    return Number.isNaN(time) ? null : new Date(time).toISOString();
  });
/** Release notes can be long, only so much is kept. */
export const Notes = z
  .string()
  .nullish()
  .transform((text) => (text ?? "").slice(0, 20_000));

export const decode = (part: string) => {
  try {
    return decodeURIComponent(part);
  } catch {
    return part;
  }
};
