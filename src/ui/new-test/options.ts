import {
  networkOf,
  ownValuesOf,
  parseOwn,
  type NetworkChoice,
  type OwnValues,
} from "@/network/conditions";
import type { Limits } from "@/types/accounts";
import type { InstallMode } from "@/types/host-protocol";
import type { NewTest, SystemOffer } from "@/types/tests";
import type { z } from "zod";

/** What a machine may reach from the start. */
export type StartNetwork = "default" | "internet" | "off";
/** How good the connection is from the start. */
export type StartConnection = Exclude<NetworkChoice, "off" | "offline">;

/** What few people change about a test. */
export interface Options {
  /** Empty takes the suggested one. */
  name: string;
  /** Which size by system. Missing is the default. */
  sizes: Record<string, number>;
  network: StartNetwork;
  connection: StartConnection;
  own: OwnValues;
  /** Off asks the server not to record, on leaves it to the server. */
  record: boolean;
  /** Null is as set in the app. */
  install: InstallMode | null;
  /** Zero is the longest the server allows. */
  minutes: number;
  private: boolean;
  /** Empty lets the server pick one. */
  host: string;
}

export const noOptions: Options = {
  name: "",
  sizes: {},
  network: "default",
  connection: "normal",
  own: ownValuesOf({}),
  record: true,
  install: null,
  minutes: 0,
  private: false,
  host: "",
};

/** A system with only the sizes this person may open. */
export const allowedSizes = (
  system: SystemOffer,
  { maxMemoryMb }: Limits,
): SystemOffer => ({
  ...system,
  sizes: system.sizes.filter(
    ({ memoryMb }) => maxMemoryMb === null || memoryMb <= maxMemoryMb,
  ),
});

/** The hosts that can open all of these systems. */
export const hostsFor = (systems: SystemOffer[]) =>
  (systems[0]?.hosts ?? []).filter(({ id }) =>
    systems.every((system) =>
      system.hosts.some((host) => host.id === id && host.state === "ready"),
    ),
  );

/** Missing leaves the network to the settings of the server. */
function startNetwork({
  network,
  connection,
  own,
}: Options): z.input<typeof NewTest>["network"] {
  if (network === "off") return { mode: "off" };
  const mode = network === "default" ? undefined : network;
  const conditions =
    connection === "normal"
      ? undefined
      : connection === "own"
        ? (parseOwn(own) ?? undefined)
        : networkOf(connection).conditions;
  return mode || conditions ? { mode, conditions } : undefined;
}

const LOCALE = /^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/;

/** The request that opens the test. */
export function newTestOf(
  name: string,
  build: string | undefined,
  systems: SystemOffer[],
  options: Options,
): z.input<typeof NewTest> {
  const { minutes, sizes, record, install } = options;
  const { language } = navigator;
  return {
    name: (options.name.trim() || name).slice(0, 100).trim(),
    build,
    systems: systems.map(({ id, sizes: offered }) => ({
      system: id,
      size: offered[sizes[id] ?? 0],
    })),
    network: startNetwork(options),
    record: record ? undefined : false,
    install: install && build ? install : undefined,
    lifetimeSeconds: minutes ? minutes * 60 : undefined,
    private: options.private,
    // A system chosen later may not be built there.
    host: hostsFor(systems).find(({ id }) => id === options.host)?.id,
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    locale: LOCALE.test(language) ? language : undefined,
  };
}
