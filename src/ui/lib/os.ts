import { OS_LOGO_IDS } from "@/components/os-logo-ids";

/** The logo for a system, from an id like "windows-11" or "debian-13". */
export const osOf = (system: string): string | null =>
  OS_LOGO_IDS.find((os) => system === os || system.startsWith(`${os}-`)) ??
  null;
