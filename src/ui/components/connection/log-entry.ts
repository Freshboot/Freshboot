export interface LogEntry {
  id: string;
  /** Epoch milliseconds or an ISO time. */
  timestamp: number | string;
  type: "info" | "success" | "warning" | "error";
  message: string;
  details?: string;
  /** What the work was doing when it wrote this. */
  stage?: "starting" | "connecting" | "opening";
}
