import { expect, it } from "vitest";
import {
  allowedSizes,
  hostsFor,
  newTestOf,
  noOptions,
} from "@/new-test/options";
import { networkPresets } from "@/types/network";
import { NewTest, type SystemOffer } from "@/types/tests";
import { me } from "../lib/server";

const sizes = [
  { cpus: 2, memoryMb: 2048 },
  { cpus: 4, memoryMb: 4096 },
];
const systems = [
  { id: "debian-13", sizes, hosts: [] } as unknown as SystemOffer,
];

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
    connection: "slow3g",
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
  const own = newTestOf("a", undefined, systems, {
    ...noOptions,
    network: "internet",
    connection: "own",
    own: { ...noOptions.own, delayMs: "250", lossPercent: "0.5" },
  });
  expect(own.network).toEqual({
    mode: "internet",
    conditions: { delayMs: 250, lossPercent: 0.5 },
  });
  expect(NewTest.safeParse(own).success).toBe(true);
});

it("only offers and sends a host where every system is built", () => {
  const on = (id: string, ...ready: string[]) =>
    ({
      id,
      sizes,
      hosts: ["a", "b"].map((host) => ({
        id: host,
        state: ready.includes(host) ? "ready" : "not_built",
      })),
    }) as unknown as SystemOffer;
  const everywhere = on("debian-13", "a", "b");
  const one = on("windows-11", "a");
  expect(hostsFor([everywhere]).map(({ id }) => id)).toEqual(["a", "b"]);
  expect(hostsFor([everywhere, one]).map(({ id }) => id)).toEqual(["a"]);
  const host = (chosen: SystemOffer[]) =>
    newTestOf("a", undefined, chosen, { ...noOptions, host: "b" }).host;
  expect(host([everywhere])).toBe("b");
  expect(host([everywhere, one])).toBeUndefined();
});

it("offers only the sizes a role may open", () => {
  const limits = { ...me("member").limits, maxMemoryMb: 4096 };
  const system = {
    sizes: [
      { cpus: 4, memoryMb: 8192 },
      { cpus: 2, memoryMb: 4096 },
    ],
  } as unknown as SystemOffer;
  expect(allowedSizes(system, limits).sizes).toEqual([
    { cpus: 2, memoryMb: 4096 },
  ]);
  expect(
    allowedSizes(system, { ...limits, maxMemoryMb: null }).sizes,
  ).toHaveLength(2);
});
