import type { z } from "zod";
import { LogEntry } from "@/types/host-protocol";

export type LogLine = z.infer<typeof LogEntry>;

/** Reads a kept log, one JSON object on each line. Bad lines are left out. */
export function readLog(text: string): LogLine[] {
  const lines: LogLine[] = [];
  for (const line of text.split("\n")) {
    if (!line) continue;
    try {
      const { data } = LogEntry.safeParse(JSON.parse(line));
      if (data) lines.push(data);
    } catch {
      // A line that was cut off.
    }
  }
  return lines;
}
