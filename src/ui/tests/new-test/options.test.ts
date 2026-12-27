import { expect, it } from "vitest";
import { newTestOf, noOptions } from "@/new-test/options";
import { networkPresets } from "@/types/network";
import { NewTest, type SystemOffer } from "@/types/tests";

const sizes = [
  { cpus: 2, memoryMb: 2048 },
  { cpus: 4, memoryMb: 4096 },
];
const systems = [{ id: "debian-13", sizes } as SystemOffer];

it("asks for no more than what was picked", () => {
  const body = newTestOf("Debian 13", undefined, systems, noOptions);
  expect(body).toMatchObject({
    name: "Debian 13",
    systems: [{ system: "debian-13", size: sizes[0] }],
    network: undefined,
    lifetimeSeconds: undefined,
  });
  expect(NewTest.safeParse(body).success).toBe(true);
});

it("sends every option the way the server takes it", () => {
  const body = newTestOf("x".repeat(300), undefined, systems, {
    ...noOptions,
    sizes: { "debian-13": 1 },
    network: "slow3g",
    minutes: 30,
    record: false,
    private: true,
  });
  expect(body).toMatchObject({
    systems: [{ size: sizes[1] }],
    network: { conditions: networkPresets.slow3g },
    lifetimeSeconds: 1800,
    record: false,
    private: true,
  });
  expect(body.name).toHaveLength(100);
  expect(NewTest.safeParse(body).success).toBe(true);
  const off = newTestOf("a", undefined, systems, {
    ...noOptions,
    network: "off",
  });
  expect(off.network).toEqual({ mode: "off" });
});
