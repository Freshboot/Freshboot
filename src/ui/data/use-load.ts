import { useCallback, useEffect, useState } from "react";
import type { z } from "zod";
import { onServerEvent } from "@/data/live";
import { get } from "@/lib/api";
import type { ServerEvent } from "@/types/api";

/**
 * Loads what one screen shows. It loads again after missed news and after the
 * events named.
 */
export function useLoad<T extends z.ZodType>(
  path: string | null,
  type: T,
  events: ServerEvent[] = [],
) {
  const [result, setResult] = useState<{
    path: string | null;
    data: z.output<T> | null;
    error: string | null;
  }>({ path, data: null, error: null });
  const [turn, setTurn] = useState(0);
  const reload = useCallback(() => setTurn((n) => n + 1), []);

  useEffect(() => {
    if (path === null) return;
    const load = new AbortController();
    get(path, type, load.signal).then(
      (data) => setResult({ path, data, error: null }),
      (problem: Error) => {
        if (load.signal.aborted) return;
        setResult((old) => ({
          path,
          data: old.path === path ? old.data : null,
          error: problem.message,
        }));
      },
    );
    return () => load.abort();
    // The type is a shape made once, not something that changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [path, turn]);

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
