import { useEffect, useState } from "react";
import { onServerEvent } from "@/data/live";
import { getAll } from "@/lib/api";
import { TimelineEntry } from "@/types/tests";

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
      getAll(`/tests/${test}/timeline`, TimelineEntry, signal).then(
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
