import { describe, expect, it } from "vitest";
import { connectionStage } from "@/components/connection/connection-status";
import type { LogEntry } from "@/components/connection/log-entry";

const line = (stage?: LogEntry["stage"]): LogEntry => ({
  id: String(stage),
  timestamp: "2026-01-01T09:05:07",
  type: "info",
  message: "",
  stage,
});

describe("connectionStage", () => {
  it("reads the newest line that names a stage", () => {
    expect(connectionStage([line("starting"), line("opening"), line()])).toBe(
      "opening",
    );
    expect(connectionStage([line()])).toBeUndefined();
  });
});
