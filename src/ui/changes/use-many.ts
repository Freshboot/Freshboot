import { useEffect, useRef, useState } from "react";
import type { z } from "zod";
import { get } from "@/lib/api";

/**
 * Loads things that never change, each once and only when it is asked for the
 * first time. A null means it could not be loaded.
 */
export function useMany<T extends z.ZodType>(paths: string[], type: T) {
  const [got, setGot] = useState(new Map<string, z.output<T> | null>());
  const asked = useRef(new Set<string>());
  useEffect(() => {
    for (const path of paths) {
      if (asked.current.has(path)) continue;
      asked.current.add(path);
      const put = (data: z.output<T> | null) =>
        setGot((old) => new Map(old).set(path, data));
      get(path, type).then(put, () => put(null));
    }
  });
  return got;
}
