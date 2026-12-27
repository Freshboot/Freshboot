import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { ConnectionScreen } from "@/components/connection/ConnectionScreen";
import type { LogEntry } from "@/components/connection/log-entry";
import { SurfaceScope } from "@/components/surface/surface-scope";
import "@/lib/i18n";

const line = (entry: Omit<LogEntry, "id" | "timestamp">): LogEntry => ({
  id: entry.message,
  timestamp: "2026-01-01T09:05:07",
  ...entry,
});

const card = () =>
  document.querySelector<HTMLElement>("[data-slot=connection-screen]")!;

describe("ConnectionScreen", () => {
  it("waits a moment before showing the card, so quick ones never flash", async () => {
    render(<ConnectionScreen status="connecting" name="Debian 13" />);
    expect(screen.queryByText("Debian 13")).toBeNull();
    await waitFor(() => expect(screen.getByText("Debian 13")).toBeTruthy());
    expect(card().querySelector("[data-slot=spinner]")).toBeTruthy();
  });

  it("shows the name and the stage from the log", async () => {
    render(
      <ConnectionScreen
        status="connecting"
        name="Debian 13"
        logs={[
          line({ type: "info", stage: "starting", message: "Copying" }),
          line({ type: "info", stage: "opening", message: "Asking" }),
        ]}
      />,
    );
    expect(await screen.findByText("Opening the screen")).toBeTruthy();
    expect(screen.queryByText("Retry")).toBeNull();
  });

  it("offers Retry, the last error and the open log once it fails", () => {
    const retry = vi.fn();
    render(
      <ConnectionScreen
        status="error"
        name="Debian 13"
        logs={[line({ type: "error", message: "The host ran out of memory" })]}
        onManualRetry={retry}
      />,
    );
    expect(screen.getByText("Could not connect")).toBeTruthy();
    expect(
      document
        .querySelector("[data-slot=advanced-block]")
        ?.hasAttribute("open"),
    ).toBe(true);
    expect(screen.getByRole("log").textContent).toContain("out of memory");
    fireEvent.click(screen.getByText("Retry"));
    expect(retry).toHaveBeenCalledOnce();
  });

  it("lets the user skip the wait while it retries on its own", () => {
    const retry = vi.fn();
    render(
      <ConnectionScreen
        status="error"
        attempt={2}
        maxAttempts={8}
        nextRetryInMs={4000}
        onManualRetry={retry}
      />,
    );
    expect(screen.getByText("Retrying in 4s (2/8)")).toBeTruthy();
    fireEvent.click(screen.getByText("Retry now"));
    expect(retry).toHaveBeenCalled();
  });

  it("shows an unavailable state with its hint and action, without a log", () => {
    render(
      <ConnectionScreen
        status="connected"
        unavailable={{
          title: "No screen",
          hint: "This system has none",
          action: <button type="button">Open the terminal</button>,
        }}
      />,
    );
    expect(card().getAttribute("data-status")).toBe("unavailable");
    expect(screen.getByText("This system has none")).toBeTruthy();
    expect(screen.getByText("Open the terminal")).toBeTruthy();
    expect(document.querySelector("[data-slot=advanced-block]")).toBeNull();
  });

  it("covers only the card over a live view", () => {
    render(<ConnectionScreen overlay status="error" />);
    expect(card().className).toContain("pointer-events-none");
    expect(card().style.backgroundColor).toBe("");
  });

  it("closes the tab it sits in, as Cancel while connecting and Close after", async () => {
    const close = vi.fn();
    const { rerender } = render(
      <SurfaceScope kind="tab" onClose={close}>
        <ConnectionScreen status="connecting" name="Debian 13" />
      </SurfaceScope>,
    );
    fireEvent.click(await screen.findByText("Cancel"));
    rerender(
      <SurfaceScope kind="tab" onClose={close}>
        <ConnectionScreen status="error" name="Debian 13" />
      </SurfaceScope>,
    );
    fireEvent.click(screen.getByText("Close"));
    expect(close).toHaveBeenCalledTimes(2);
  });

  it("renders nothing once connected", () => {
    const { container } = render(<ConnectionScreen status="connected" />);
    expect(container.innerHTML).toBe("");
  });
});
