import { Problem } from "../http/errors.ts";

/** Tries older than this don't count any more. */
const FORGET_MS = 60 * 60_000;
const MAX_KEYS = 10_000;

/** Makes whoever fails too often wait, twice as long each time. */
export class Waits {
  private readonly tries = new Map<
    string,
    { count: number; last: number; until: number }
  >();
  private readonly limit: { free: number; firstMs: number; maxMs: number };

  constructor(limit: { free: number; firstMs: number; maxMs: number }) {
    this.limit = limit;
  }

  /**
   * Counts a try before it is known how it ends, so many at the same time
   * don't get around the limit. Throws while the key has to wait.
   */
  take(key: string): void {
    const now = Date.now();
    let entry = this.tries.get(key);
    if (entry && entry.until > now) {
      const seconds = Math.ceil((entry.until - now) / 1000);
      throw new Problem(
        "too_many_requests",
        `Too many tries. Wait ${seconds} seconds`,
        { retryAfterSeconds: seconds },
      );
    }
    if (!entry || now - entry.last > FORGET_MS) {
      this.makeRoom(now);
      entry = { count: 0, last: now, until: 0 };
    }
    entry.count++;
    entry.last = now;
    const over = entry.count - this.limit.free;
    if (over >= 0) {
      const { firstMs, maxMs } = this.limit;
      entry.until = now + Math.min(maxMs, firstMs * 2 ** Math.min(over, 30));
    }
    // At the end again, so the first one is always the oldest.
    this.tries.delete(key);
    this.tries.set(key, entry);
  }

  /** The last try was fine, so it does not count. */
  giveBack(key: string): void {
    const entry = this.tries.get(key);
    if (!entry) return;
    entry.count--;
    entry.until = 0;
  }

  clear(key: string): void {
    this.tries.delete(key);
  }

  private makeRoom(now: number): void {
    for (const [key, { last }] of this.tries) {
      if (this.tries.size < MAX_KEYS && now - last <= FORGET_MS) return;
      this.tries.delete(key);
    }
  }
}
