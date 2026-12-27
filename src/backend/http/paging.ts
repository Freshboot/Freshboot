import type { z } from "zod";
import type { PageQuery } from "../../types/api.ts";
import { Problem } from "./errors.ts";

/** One page of a list that is in memory and sorted. The cursor is an id. */
export function pageOfList<T extends { id: string }>(
  all: T[],
  { limit, cursor }: z.output<typeof PageQuery>,
): { items: T[]; next: string | null } {
  let start = 0;
  if (cursor !== undefined) {
    start = all.findIndex((item) => item.id === cursor) + 1;
    if (start === 0) {
      throw new Problem("bad_request", "The cursor points at nothing");
    }
  }
  const items = all.slice(start, start + limit);
  const more = start + limit < all.length;
  return { items, next: more ? (items.at(-1)?.id ?? null) : null };
}
