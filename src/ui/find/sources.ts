import type { TFunction } from "i18next";
import type { FindItem } from "@/components/find-box";

/** A group in the Find box. */
export interface FindSource {
  id: string;
  /** Lower comes first. */
  order: number;
  title: (t: TFunction) => string;
  /** Everything it can find. Read again each time the box draws. */
  items: (t: TFunction) => FindItem[];
  /** Shown only once something is typed, for long lists. */
  onlyWhenAsked?: boolean;
}

const sources = new Map<string, FindSource>();

/** Adds a group to Find. The returned function takes it out again. */
export function registerFindSource(source: FindSource): () => void {
  sources.set(source.id, source);
  return () => void sources.delete(source.id);
}

/** Groups in order. */
export const findSources = () =>
  [...sources.values()].sort((a, b) => a.order - b.order);

/** Every word typed has to be somewhere in the title or the keywords. */
export function matches(item: FindItem, query: string): boolean {
  const text =
    `${item.title} ${item.hint ?? ""} ${item.keywords ?? ""}`.toLowerCase();
  return query
    .toLowerCase()
    .split(/\s+/)
    .every((word) => text.includes(word));
}
