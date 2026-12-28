import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { System } from "../../../types/systems.ts";
import type { HostRegistry } from "../../hosts/registry.ts";
import { SystemUpdates } from "../../hosts/updates.ts";
import type { Settings } from "../../settings/settings.ts";
import { debian } from "../lib/machines.ts";

const DAY = 24 * 60 * 60_000;
const daysAgo = (days: number) => new Date(Date.now() - days * DAY).toJSON();

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

function start(systems: System[], { on = true, settled = true } = {}) {
  const request = vi.fn(() => Promise.reject(new Error("the host is busy")));
  const host = {
    id: "builtin",
    settled,
    request,
    ourTime: (time: string) => time,
    toJSON: () => ({ enabled: true, systems }),
  };
  const updates = new SystemUpdates(
    { list: () => [host] } as unknown as HostRegistry,
    { get: () => on } as unknown as Settings,
  );
  return { request, updates };
}

it("updates one system that is a month old", async () => {
  const { request, updates } = start([
    { ...debian, id: "new", builtAt: daysAgo(29) },
    { ...debian, id: "missing", state: "not_built" },
    { ...debian, id: "phone", family: "android", builtAt: daysAgo(90) },
    { ...debian, id: "old", builtAt: daysAgo(31) },
    { ...debian, id: "older", builtAt: daysAgo(90) },
  ]);
  await vi.advanceTimersByTimeAsync(10 * 60_000);
  expect(request.mock.calls).toEqual([
    ["systems.build", { system: "old", accepted: [], refresh: true }],
  ]);
  // That one failed, so the next one has its turn, and then nobody for a day.
  await vi.advanceTimersByTimeAsync(DAY / 2);
  expect(request).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(DAY);
  expect(request.mock.calls.length).toBeGreaterThan(3);
  updates.close();
  request.mockClear();
  await vi.advanceTimersByTimeAsync(3 * DAY);
  expect(request).not.toHaveBeenCalled();
});

it("makes an evaluation new before it ends, also without monthly updates", async () => {
  const { request, updates } = start(
    [
      { ...debian, id: "fine", builtAt: daysAgo(80), expiresAt: daysAgo(-15) },
      { ...debian, id: "ends", builtAt: daysAgo(1), expiresAt: daysAgo(-13) },
    ],
    { on: false },
  );
  await vi.advanceTimersByTimeAsync(DAY / 2);
  expect(request.mock.calls).toEqual([
    ["systems.build", { system: "ends", accepted: [], refresh: true }],
  ]);
  updates.close();
});

it("leaves systems alone", async () => {
  const old = { ...debian, builtAt: daysAgo(90) };
  const build = {
    step: "setup",
    number: 1,
    steps: 2,
    message: "Installing",
    startedAt: daysAgo(0),
  };
  const all = [
    start([old], { on: false }),
    start([old], { settled: false }),
    start([old, { ...debian, id: "other", state: "building", build }]),
  ];
  await vi.advanceTimersByTimeAsync(DAY);
  for (const { request, updates } of all) {
    expect(request).not.toHaveBeenCalled();
    updates.close();
  }
});
