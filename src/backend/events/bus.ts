import { randomBytes } from "node:crypto";
import type { ServerEvent, ServerEventData } from "../../types/api.ts";
import type { Caller } from "../auth/permissions.ts";

/** Who may get an event. */
type Audience = (caller: Caller) => boolean;

export interface PublishedEvent {
  id: string;
  event: ServerEvent;
  data: unknown;
  audience: Audience;
}

/** How many events are kept for browsers that come back after a break. */
const KEPT = 1000;

const everyoneSignedIn: Audience = (caller) => caller.kind === "user";

/** Passes news to every open event stream. */
export class EventBus {
  // New on each start, so an id from before a restart is not mixed up.
  private readonly boot = randomBytes(6).toString("hex");
  private readonly kept: PublishedEvent[] = [];
  private readonly listeners = new Set<(event: PublishedEvent) => void>();
  private count = 0;

  publish<E extends ServerEvent>(
    event: E,
    data: ServerEventData<E>,
    audience: Audience = everyoneSignedIn,
  ): void {
    const published = {
      id: `${this.boot}-${++this.count}`,
      event,
      data,
      audience,
    };
    this.kept.push(published);
    if (this.kept.length > KEPT) this.kept.shift();
    for (const listener of this.listeners) listener(published);
  }

  /** The newest id, for a stream that starts now. */
  get lastId(): string {
    return `${this.boot}-${this.count}`;
  }

  /** What came after an event, or null when that is not known any more. */
  since(id: string): PublishedEvent[] | null {
    const [boot, number] = id.split("-");
    const last = Number(number);
    if (boot !== this.boot || !Number.isInteger(last) || last > this.count) {
      return null;
    }
    const missed = this.count - last;
    if (missed > this.kept.length) return null;
    return missed === 0 ? [] : this.kept.slice(-missed);
  }

  subscribe(listener: (event: PublishedEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
}
