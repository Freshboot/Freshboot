import { afterEach, expect, it, vi } from "vitest";
import { live, startLive } from "@/data/live";
import { FakeEventSource, fakeServer } from "../lib/server";
import type { SystemOffer, Test } from "@/types/tests";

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

const system = (id: string, buildMb: number): SystemOffer => ({
  id,
  name: id,
  family: "linux",
  version: "1",
  form: "desktop",
  sizes: [{ cpus: 2, memoryMb: 2048 }],
  licenses: [],
  buildMb,
  available: true,
  hosts: [],
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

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

it("keeps the order of the systems when one of them changes", async () => {
  const systems = ["windows-11", "debian-13", "android-16-phone"].map(
    (id, at) => system(id, (at + 1) * 1000),
  );
  fakeServer({ "/systems": { items: systems, next: null } });
  const stop = startLive(false);
  FakeEventSource.last.send("reset", {});
  await vi.waitFor(() => expect(live.get().systems).toHaveLength(3));
  FakeEventSource.last.send("system.changed", system("debian-13", 5000));
  FakeEventSource.last.send("system.changed", system("fedora-45", 6000));
  const now = live.get().systems!.map(({ id, buildMb }) => [id, buildMb]);
  expect(now).toEqual([
    ["windows-11", 1000],
    ["debian-13", 5000],
    ["android-16-phone", 3000],
    ["fedora-45", 6000],
  ]);
  stop();
});

it("loads again when a request failed and the stream stayed open", async () => {
  fakeServer({ "/tests": { items: [test], next: null } });
  const works = fetch;
  vi.stubGlobal("fetch", () =>
    Promise.reject(new TypeError("Failed to fetch")),
  );
  vi.useFakeTimers();
  const stop = startLive(false);
  FakeEventSource.last.send("reset", {});
  await vi.advanceTimersByTimeAsync(0);
  expect(live.get()).toMatchObject({ error: "Failed to fetch", tests: null });
  vi.stubGlobal("fetch", works);
  await vi.advanceTimersByTimeAsync(3000);
  expect(live.get()).toMatchObject({ error: null, tests: [{ id: "t_1" }] });
  stop();
});
