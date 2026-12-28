import { useCallback, useEffect, useState } from "react";
import type { z } from "zod";
import { onServerEvent } from "@/data/live";
import { AGAIN_MS, get, getAll } from "@/lib/api";
import type { ServerEvent } from "@/types/api";

/** Loads a whole list, every page of it, and keeps it current like `useLoad`. */
export function useList<T extends z.ZodType>(
  path: string,
  item: T,
  events: ServerEvent[] = [],
) {
  return useLoaded(path, (signal) => getAll(path, item, signal), events);
}

/**
 * Loads what one screen shows. It loads again after missed news and after the
 * events named.
 */
export function useLoad<T extends z.ZodType>(
  path: string | null,
  type: T,
  events: ServerEvent[] = [],
) {
  return useLoaded(
    path,
    (signal) => get(path ?? "", type, signal) as Promise<z.output<T>>,
    events,
  );
}

function useLoaded<D>(
  path: string | null,
  request: (signal: AbortSignal) => Promise<D>,
  events: ServerEvent[],
) {
  const [result, setResult] = useState<{
    path: string | null;
    data: D | null;
    error: string | null;
  }>({ path, data: null, error: null });
  const [turn, setTurn] = useState(0);
  const reload = useCallback(() => setTurn((n) => n + 1), []);

  useEffect(() => {
    if (path === null) return;
    const load = new AbortController();
    let again: ReturnType<typeof setTimeout> | undefined;
    request(load.signal).then(
      (data) => setResult({ path, data, error: null }),
      (problem: Error) => {
        if (load.signal.aborted) return;
        setResult((old) => ({
          path,
          data: old.path === path ? old.data : null,
          error: problem.message,
        }));
        // This is what fetch throws when no answer came at all.
        if (problem instanceof TypeError) again = setTimeout(reload, AGAIN_MS);
      },
    );
    return () => {
      load.abort();
      clearTimeout(again);
    };
    // What is asked for follows from the path.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [path, turn, reload]);

  const names = events.join(" ");
  useEffect(() => {
    const stops = ["reset", ...(names ? names.split(" ") : [])].map((name) =>
      onServerEvent(name as ServerEvent, reload),
    );
    return () => stops.forEach((stop) => stop());
  }, [names, reload]);

  const current = result.path === path ? result : null;
  return {
    data: current?.data ?? null,
    error: current?.error ?? null,
    reload,
  };
}
