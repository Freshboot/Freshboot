import { afterEach, expect, it, vi } from "vitest";
import { live, startLive } from "@/data/live";
import { FakeEventSource, fakeServer } from "../lib/server";
import type { Test } from "@/types/tests";

const test: Test = {
  id: "t_1",
  name: "First",
  owner: null,
  private: false,
  state: "running",
  setup: {
    systems: [{ system: "debian-13" }],
    network: { mode: "internet", conditions: {} },
    record: false,
    lifetimeSeconds: 3600,
    timeZone: "UTC",
    locale: "en-US",
  },
  createdAt: "2026-01-01T00:00:00.000Z",
  endedAt: null,
  ownerName: null,
  pinned: false,
  keptUntil: null,
  mark: null,
  machines: [],
};

afterEach(() => vi.unstubAllGlobals());

it("keeps news that arrives while it is loading", async () => {
  fakeServer({ "/tests": { items: [test], next: null } });
  const stop = startLive(false);
  FakeEventSource.last.send("reset", {});
  const { machines: _, ...changed } = test;
  FakeEventSource.last.send("test.changed", { ...changed, name: "Renamed" });
  await vi.waitFor(() => expect(live.get().tests?.[0]?.name).toBe("Renamed"));
  expect(live.get().tests).toHaveLength(1);
  FakeEventSource.last.send("test.deleted", { id: "t_1" });
  expect(live.get().tests).toEqual([]);
  stop();
  expect(live.get().tests).toBeNull();
});
