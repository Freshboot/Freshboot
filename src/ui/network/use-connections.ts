import { useEffect, useState } from "react";
import { z } from "zod";
import { onServerEvent } from "@/data/live";
import { get } from "@/lib/api";
import { Count } from "@/types/common";
import { MachineConnection } from "@/types/network";

const Answer = z.object({
  connections: z.array(MachineConnection),
  next: Count,
  dropped: Count,
});

/**
 * Every connection of a machine, the newest first. After the first answer only
 * what changed is loaded.
 */
export function useConnections(machine: string) {
  const [list, setList] = useState<MachineConnection[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    const load = new AbortController();
    const known = new Map<string, MachineConnection>();
    let after = 0;
    let busy = false;
    /** News came while it was loading. */
    let again = false;
    const read = async () => {
      if (busy) return void (again = true);
      busy = true;
      try {
        do {
          again = false;
          const answer = await get(
            `/machines/${machine}/connections?after=${after}`,
            Answer,
            load.signal,
          );
          after = answer.next;
          for (const one of answer.connections) {
            known.set(`${one.run}:${one.id}`, one);
          }
          setList(
            [...known.values()].sort(
              (a, b) => b.at.localeCompare(a.at) || b.id - a.id,
            ),
          );
          setError(null);
        } while (again);
      } catch (problem) {
        if (!load.signal.aborted) setError((problem as Error).message);
      }
      busy = false;
    };
    const stops = [
      onServerEvent("connections.changed", (news) => {
        if (news.machine === machine) void read();
      }),
      onServerEvent("reset", () => void read()),
    ];
    void read();
    return () => {
      load.abort();
      for (const stop of stops) stop();
      setList(null);
      setError(null);
    };
  }, [machine]);
  return { list, error };
}
