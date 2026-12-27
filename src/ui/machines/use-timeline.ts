import { useEffect, useState } from "react";
import { onServerEvent } from "@/data/live";
import { get } from "@/lib/api";
import { pageOf } from "@/types/api";
import { TimelineEntry } from "@/types/tests";

const Page = pageOf(TimelineEntry);
/** A test that runs for days can have more, the start of it is enough then. */
const MOST_PAGES = 20;

async function loadAll(test: string, signal: AbortSignal) {
  const all: TimelineEntry[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < MOST_PAGES; page++) {
    const after: string = cursor ? `&cursor=${encodeURIComponent(cursor)}` : "";
    const { items, next } = await get(
      `/tests/${test}/timeline?limit=200${after}`,
      Page,
      signal,
    );
    all.push(...items);
    cursor = next;
    if (!cursor) break;
  }
  return all;
}

/** What happened to one machine, oldest first, kept current. */
export function useTimeline(test: string, machine: string) {
  const [entries, setEntries] = useState<Map<number, TimelineEntry> | null>(
    null,
  );
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let load = new AbortController();
    /** News from while it loads. */
    let early: TimelineEntry[] = [];
    const add = (more: TimelineEntry[]) =>
      setEntries((old) => {
        const next = new Map(old);
        for (const entry of more) next.set(entry.id, entry);
        return next;
      });
    const reload = () => {
      load.abort();
      load = new AbortController();
      const { signal } = load;
      loadAll(test, signal).then(
        (all) => {
          setError(null);
          add([...all, ...early]);
          early = [];
        },
        (problem: Error) => {
          if (!signal.aborted) setError(problem.message);
        },
      );
    };
    const stops = [
      onServerEvent("timeline.changed", (entry) => {
        if (entry.test !== test) return;
        early.push(entry);
        add([entry]);
      }),
      onServerEvent("reset", reload),
    ];
    reload();
    return () => {
      load.abort();
      for (const stop of stops) stop();
      setEntries(null);
      setError(null);
    };
  }, [test]);
  return {
    error,
    entries: entries
      ? [...entries.values()]
          .filter((entry) => entry.machine === machine)
          .sort((a, b) => a.at.localeCompare(b.at) || a.id - b.id)
      : null,
  };
}
