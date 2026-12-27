import type { Limits, Role } from "../../types/accounts.ts";
import type { Settings } from "../settings/settings.ts";

const lower = (all: number, own: number | null) => Math.min(all, own ?? all);

/** What a role may do. Admins only have the limits that count for everyone. */
export function limitsFor(role: Role, settings: Settings): Limits {
  const perPerson = settings.get("machines.perPerson");
  const maxMinutes = settings.get("machines.maxMinutes");
  if (role === "admin") {
    return {
      perPerson,
      maxMinutes,
      maxMemoryMb: null,
      windows: true,
      links: true,
      shareOutside: true,
    };
  }
  return {
    perPerson: lower(perPerson, settings.get("members.perPerson")),
    maxMinutes: lower(maxMinutes, settings.get("members.maxMinutes")),
    maxMemoryMb: settings.get("members.maxMemoryMb"),
    windows: settings.get("members.windows"),
    links: settings.get("members.links"),
    shareOutside: settings.get("members.shareOutside"),
  };
}
