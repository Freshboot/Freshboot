import { z } from "zod";
import {
  ApiError,
  serverEvents,
  type ServerEvent,
  type ServerEventData,
} from "@/types/api";

// The server does not allow pages to make code from text, which zod would try.
z.config({ jitless: true });

/** A request the server turned down, with its code and message. */
class RequestFailed extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "RequestFailed";
    this.code = code;
  }
}

/** Gets one thing from the API and checks its shape. */
export async function get<T extends z.ZodType>(
  path: string,
  type: T,
  signal?: AbortSignal,
): Promise<z.output<T>> {
  const response = await fetch(`/api/v1${path}`, { signal });
  if (!response.ok) {
    const problem = ApiError.safeParse(await response.json().catch(() => null));
    const { code, message } = problem.data?.error ?? {
      code: "internal",
      message: `${response.status} ${response.statusText}`,
    };
    throw new RequestFailed(code, message);
  }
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
