import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { App } from "@/App";
import "@/lib/i18n";
import type { Host } from "@/types/api";

const host: Host = {
  id: "builtin",
  name: "This server",
  state: "never_connected",
  enabled: true,
  maxMachines: null,
  since: null,
  protocol: null,
  facts: null,
  health: null,
  systems: [],
};

/** Stands in for the browser's EventSource, which jsdom does not have. */
class FakeEventSource extends EventTarget {
  static readonly CLOSED = 2;
  static last: FakeEventSource;
  readyState = 1;
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;

  constructor() {
    super();
    FakeEventSource.last = this;
  }

  close() {
    this.readyState = FakeEventSource.CLOSED;
  }

  send(name: string, data: unknown) {
    act(() => {
      this.dispatchEvent(
        new MessageEvent(name, { data: JSON.stringify(data) }),
      );
    });
  }
}

const answer = vi.fn<() => Promise<Response>>();

beforeEach(() => {
  vi.stubGlobal("EventSource", FakeEventSource);
  vi.stubGlobal("fetch", answer);
  answer.mockImplementation(async () =>
    Response.json({ items: [host], next: null }),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it("lists hosts and follows their state", async () => {
  render(<App />);
  screen.getByText("Loading hosts");
  FakeEventSource.last.send("reset", {});
  await screen.findByText("Never connected");
  FakeEventSource.last.send("host.changed", { ...host, state: "connected" });
  screen.getByText("Connected");
  expect(screen.getAllByRole("listitem")).toHaveLength(1);
});

it("says what is wrong", async () => {
  answer.mockResolvedValue(
    Response.json(
      { error: { code: "unauthorized", message: "Sign in first" } },
      { status: 401 },
    ),
  );
  render(<App />);
  FakeEventSource.last.send("reset", {});
  await screen.findByText("Could not load the hosts: Sign in first");
  act(() => FakeEventSource.last.onerror?.());
  screen.getByText("The server does not answer. Trying again");
});
