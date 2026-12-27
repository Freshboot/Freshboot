import type { LogEntry } from "./log-entry";

export type ConnectionStatus =
  "connecting" | "connected" | "error" | "disconnected";

/** Where the connection is now, from the newest log line that says. */
export function connectionStage(
  logs: readonly LogEntry[],
): LogEntry["stage"] | undefined {
  return logs.findLast((entry) => entry.stage)?.stage;
}
