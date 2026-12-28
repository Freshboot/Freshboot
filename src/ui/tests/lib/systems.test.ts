import { expect, it } from "vitest";
import { lowDisk, type SystemHost } from "@/lib/systems";
import type { Host } from "@/types/api";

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
