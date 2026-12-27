import { useCallback, useEffect, useState } from "react";
import { onServerEvent } from "@/data/live";
import { get } from "@/lib/api";
import { pageOf } from "@/types/api";
import { Test } from "@/types/tests";

const Page = pageOf(Test);
const EACH = 50;

/** Finished tests that match a query, more on request, kept current. */
export function useResults(query: string) {
  const [pages, setPages] = useState(1);
  const [result, setResult] = useState<{
    query: string;
    tests: Test[];
    more: boolean;
  }>();
  const [error, setError] = useState<string | null>(null);
  const [turn, setTurn] = useState(0);

  useEffect(() => {
    const load = new AbortController();
    const read = async () => {
      const tests: Test[] = [];
      let cursor: string | null = null;
      for (let page = 0; page < pages; page++) {
        const after: string = cursor
          ? `&cursor=${encodeURIComponent(cursor)}`
          : "";
        const found: { items: Test[]; next: string | null } = await get(
          `/tests?open=false&limit=${EACH}${query}${after}`,
          Page,
          load.signal,
        );
        tests.push(...found.items);
        cursor = found.next;
        if (!cursor) break;
      }
      setResult({ query, tests, more: cursor !== null });
      setError(null);
    };
    read().catch((problem: Error) => {
      if (!load.signal.aborted) setError(problem.message);
    });
    return () => load.abort();
  }, [query, pages, turn]);

  useEffect(() => {
    // A test that finishes, is marked or is removed changes the list.
    let soon: ReturnType<typeof setTimeout> | undefined;
    const again = () => {
      clearTimeout(soon);
      soon = setTimeout(() => setTurn((n) => n + 1), 500);
    };
    const stops = (
      ["test.changed", "test.deleted", "machine.changed", "reset"] as const
    ).map((name) => onServerEvent(name, again));
    return () => {
      clearTimeout(soon);
      for (const stop of stops) stop();
    };
  }, []);

  const loadMore = useCallback(() => setPages((n) => n + 1), []);
  const current = result?.query === query ? result : null;
  return {
    tests: current?.tests ?? null,
    more: current?.more ?? false,
    loadMore,
    error,
  };
}
