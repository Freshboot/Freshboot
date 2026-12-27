import type { AcceptedLicense } from "@/types/systems";
import type { SystemOffer } from "@/types/tests";

/** The licenses that have a step, with the text of their publisher. */
export const LICENSES = {
  windows: "https://www.microsoft.com/en-us/useterms",
  android_sdk: "https://developer.android.com/studio/terms",
} as const;

type License = keyof typeof LICENSES;

export const isKnown = (license: string): license is License =>
  Object.hasOwn(LICENSES, license);

/** The licenses these systems need, each once. */
export const licensesOf = (systems: SystemOffer[]) => [
  ...new Set(systems.flatMap((system) => system.licenses)),
];

/** Those that somebody still has to accept. */
export const openLicenses = (
  systems: SystemOffer[],
  accepted: AcceptedLicense[],
) =>
  licensesOf(systems).filter(
    (license) => !accepted.some((one) => one.license === license),
  );
