import { Button } from "@/components/button";
import { ShieldIcon } from "@/components/icons";
import { ConnectionScreen } from "@/components/connection/ConnectionScreen";
import type { LogEntry } from "@/components/connection/log-entry";
import { Section } from "./component-sections";

const AT = Date.UTC(2026, 0, 1, 21, 4, 10);

function log(lines: Omit<LogEntry, "id" | "timestamp">[]): LogEntry[] {
  return lines.map((line, index) => ({
    ...line,
    id: String(index),
    timestamp: AT + index * 120,
  }));
}

const STARTING = log([
  { type: "info", stage: "starting", message: "Starting Windows 11" },
  { type: "success", message: "The machine is running" },
  { type: "info", stage: "connecting", message: "Opening the screen" },
]);

const FAILED = log([
  { type: "info", stage: "starting", message: "Starting Windows 11" },
  { type: "warning", message: "The host is low on memory" },
  { type: "error", message: "The host has no free memory for this machine" },
]);

function Sample({
  label,
  live = false,
  children,
}: {
  label: string;
  /** Draws a screen behind it, for the over a live view state. */
  live?: boolean;
  children: React.ReactNode;
}) {
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <span className="text-small text-fg-dim">{label}</span>
      <div className="relative h-dialog overflow-hidden rounded-card line-box bg-content">
        {live && (
          <pre className="overflow-hidden p-3 font-mono text-small text-fg-dim">
            {"Microsoft Windows\n"}
            {"C:\\Users\\tester> app --version\n"}
            {"1.4.0\n"}
          </pre>
        )}
        {children}
      </div>
    </div>
  );
}

const noop = () => {};

/** Every state of the one connection screen. */
export function ConnectionSection() {
  return (
    <Section id="connection" title="Connection screen">
      <div className="grid gap-4 lg:grid-cols-2">
        <Sample label="Connecting">
          <ConnectionScreen
            status="connecting"
            name="Windows 11"
            detail="On This server"
            logs={STARTING}
            onClose={noop}
          />
        </Sample>
        <Sample label="Failed">
          <ConnectionScreen
            status="error"
            name="Windows 11"
            detail="On This server"
            logs={FAILED}
            onManualRetry={noop}
            onClose={noop}
          />
        </Sample>
        <Sample label="Retrying on its own">
          <ConnectionScreen
            status="error"
            name="Windows 11"
            logs={FAILED}
            attempt={2}
            maxAttempts={5}
            nextRetryInMs={4000}
            onManualRetry={noop}
            onClose={noop}
          />
        </Sample>
        <Sample label="Dropped, over a live view" live>
          <ConnectionScreen
            overlay
            status="disconnected"
            name="Windows 11"
            logs={FAILED}
            errorDetail="The connection to the server was lost"
            disconnectedMessage="Connection lost"
            onManualRetry={noop}
            onClose={noop}
          />
        </Sample>
        <Sample label="With another action">
          <ConnectionScreen
            status="error"
            name="Fedora 43"
            errorDetail="This system is not built yet"
            onClose={noop}
            extraActions={
              <Button>
                <ShieldIcon />
                Build it
              </Button>
            }
          />
        </Sample>
        <Sample label="Cannot run here">
          <ConnectionScreen
            status="error"
            message="Android 16"
            unavailable={{
              title: "This host can't run Android",
              hint: "Android needs a processor with virtualization turned on.",
              action: <Button>Host settings</Button>,
            }}
            onClose={noop}
          />
        </Sample>
      </div>
    </Section>
  );
}
