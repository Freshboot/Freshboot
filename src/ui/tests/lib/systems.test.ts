import { expect, it } from "vitest";
import { lowDisk, readiness, type SystemHost } from "@/lib/systems";
import type { Host } from "@/types/api";
import type { SystemOffer } from "@/types/tests";

const on = [
  { id: "a", name: "Berlin" },
  { id: "b", name: "Oslo" },
  { id: "c", name: "Rome" },
] as SystemHost[];
const known = [
  { id: "a", health: { diskFreeMb: 30_000 } },
  { id: "b", health: { diskFreeMb: 90_000 } },
  { id: "c", health: null },
] as unknown as Host[];

it("names the hosts with too little disk for a build", () => {
  expect(lowDisk({ buildMb: 45_000 }, on, known)).toEqual([
    { id: "a", name: "Berlin", free: 30_000 },
  ]);
});

it("says nothing when it does not know", () => {
  expect(lowDisk({}, on, known)).toEqual([]);
  expect(lowDisk({ buildMb: 45_000 }, on, null)).toEqual([]);
});

it("does not say building before a host has room for it", () => {
  const offer = (...steps: string[]) =>
    ({
      available: false,
      hosts: steps.map((step) => ({
        connected: true,
        enabled: true,
        state: "building",
        build: { step },
      })),
    }) as unknown as SystemOffer;
  expect(readiness(offer("wait"))).toBe("waiting");
  expect(readiness(offer("wait", "install"))).toBe("building");
});
