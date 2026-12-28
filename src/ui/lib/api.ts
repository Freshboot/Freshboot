import "./strict-zod";
import type { z } from "zod";
import {
  ApiError,
  pageOf,
  serverEvents,
  type ServerEvent,
  type ServerEventData,
} from "@/types/api";
import { Shared } from "@/types/share";

/** A request the server turned down, with its code and message. */
export class RequestFailed extends Error {
  readonly code: string;
  readonly status: number;
  /** Seconds to wait, when the server says so. */
  readonly retryAfter: number | null;

  constructor(
    code: string,
    message: string,
    status: number,
    retryAfter: number | null,
  ) {
    super(message);
    this.name = "RequestFailed";
    this.code = code;
    this.status = status;
    this.retryAfter = retryAfter;
  }
}

let unauthorized = () => {};

/** Runs when the server says the request came from nobody. */
export function onUnauthorized(run: () => void) {
  unauthorized = run;
}

async function request(
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
  path: string,
  body?: unknown,
  signal?: AbortSignal,
  contentType = "application/octet-stream",
): Promise<Response> {
  const raw = body instanceof Blob;
  const response = await fetch(`/api/v1${path}`, {
    method,
    signal,
    headers:
      body === undefined
        ? undefined
        : { "Content-Type": raw ? contentType : "application/json" },
    body: body === undefined ? undefined : raw ? body : JSON.stringify(body),
  });
  if (response.ok) return response;
  const problem = ApiError.safeParse(await response.json().catch(() => null));
  const { code, message } = problem.data?.error ?? {
    code: "internal",
    message: `${response.status} ${response.statusText}`,
  };
  // A shared link that ended says nothing about who is signed in.
  if (response.status === 401 && !path.startsWith("/shared/")) unauthorized();
  const after = Number(response.headers.get("Retry-After"));
  throw new RequestFailed(code, message, response.status, after || null);
}

/** Gets one thing from the API and checks its shape. */
export async function get<T extends z.ZodType>(
  path: string,
  type: T,
  signal?: AbortSignal,
): Promise<z.output<T>> {
  const response = await request("GET", path, undefined, signal);
  return type.parse(await response.json());
}

/** A list this long is cut off, the start of it is enough then. */
const MOST_PAGES = 20;

/** Gets every page of a list. */
export async function getAll<T extends z.ZodType>(
  path: string,
  item: T,
  signal?: AbortSignal,
): Promise<z.output<T>[]> {
  const page = pageOf(item);
  const all: z.output<T>[] = [];
  let cursor: string | null = null;
  for (let turn = 0; turn < MOST_PAGES; turn++) {
    const after: string = cursor ? `&cursor=${encodeURIComponent(cursor)}` : "";
    const answer = await get(`${path}?limit=200${after}`, page, signal);
    all.push(...(answer.items as z.output<T>[]));
    cursor = answer.next;
    if (!cursor) break;
  }
  return all;
}

/** A change whose answer nobody needs. */
export async function send(
  method: "POST" | "PUT" | "PATCH" | "DELETE",
  path: string,
  body?: unknown,
): Promise<void> {
  await request(method, path, body);
}

/**
 * A change that answers with something, checked like `get`. A Blob goes as it
 * is, as plain bytes unless a content type is given.
 */
export async function ask<T extends z.ZodType>(
  method: "POST" | "PUT" | "PATCH",
  path: string,
  body: unknown,
  type: T,
  contentType?: string,
): Promise<z.output<T>> {
  const response = await request(method, path, body, undefined, contentType);
  return type.parse(await response.json());
}

interface EventHandlers {
  /** Load everything again, news was missed. Also called at the start. */
  onReset(): void;
  /** Whether the server can be reached right now. */
  onOnline(online: boolean): void;
  on: { [E in ServerEvent]?: (data: ServerEventData<E>) => void };
}

/** How long to wait after the browser itself gives up on the stream. */
const AGAIN_MS = 3000;

/** Follows a shared link. The browser connects again by itself. */
export function followShared(
  share: string,
  { onNews, onBreak }: { onNews: (news: Shared) => void; onBreak: () => void },
): () => void {
  const source = new EventSource(`/api/v1/shared/${share}/events`);
  source.addEventListener("shared", ({ data }: MessageEvent<string>) =>
    onNews(Shared.parse(JSON.parse(data))),
  );
  source.onerror = onBreak;
  return () => source.close();
}

/** Follows the news of the server until the returned function is called. */
export function followEvents(handlers: EventHandlers): () => void {
  let source: EventSource;
  let again: ReturnType<typeof setTimeout> | undefined;
  const connect = () => {
    source = new EventSource("/api/v1/events");
    source.onopen = () => handlers.onOnline(true);
    source.addEventListener("reset", () => handlers.onReset());
    source.onerror = () => {
      handlers.onOnline(false);
      if (source.readyState === EventSource.CLOSED) {
        again = setTimeout(connect, AGAIN_MS);
      }
    };
    for (const [name, handler] of Object.entries(handlers.on)) {
      const type = serverEvents[name as ServerEvent];
      source.addEventListener(name, ({ data }: MessageEvent<string>) => {
        // The name belongs to both, which TypeScript can't see here.
        (handler as (data: unknown) => void)(type.parse(JSON.parse(data)));
      });
    }
  };
  connect();
  return () => {
    clearTimeout(again);
    source.close();
  };
}
