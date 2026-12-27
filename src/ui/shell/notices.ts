import type { TFunction } from "i18next";
import { isOpen } from "@/lib/machines";
import type { Host } from "@/types/api";
import type { SystemOffer, Test } from "@/types/tests";

export interface Notice {
  id: string;
  text: string;
  /** Where to look. */
  path: string;
}

/** Things that went wrong and still are, from what the app knows now. */
export function noticesOf(
  t: TFunction,
  {
    tests,
    systems,
    hosts,
  }: {
    tests: Test[] | null;
    systems: SystemOffer[] | null;
    hosts: Host[] | null;
  },
): Notice[] {
  return [
    ...(hosts ?? [])
      .filter((host) => host.state === "lost")
      .map((host) => ({
        id: `host:${host.id}`,
        text: t("notices.hostLost", { name: host.name }),
        path: "/systems",
      })),
    ...(systems ?? []).flatMap((system) =>
      system.hosts
        .filter((host) => host.state === "failed")
        .map((host) => ({
          id: `system:${system.id}:${host.id}`,
          text: t("notices.buildFailed", {
            system: system.name,
            host: host.name,
          }),
          path: "/systems",
        })),
    ),
    ...(tests ?? []).flatMap((test) =>
      test.machines
        .filter((machine) => machine.state.state === "failed")
        .map((machine) => ({
          id: `machine:${machine.id}`,
          text: t("notices.machineFailed", {
            system: machine.system.name,
            test: test.name,
          }),
          path: `/tests/${test.id}/${machine.id}`,
        })),
    ),
    ...(tests ?? []).flatMap((test) =>
      test.machines
        .filter((machine) => machine.closingSoon && isOpen(machine))
        .map((machine) => ({
          id: `closing:${machine.id}`,
          text: t("notices.closingSoon", {
            system: machine.system.name,
            test: test.name,
          }),
          path: `/tests/${test.id}/${machine.id}`,
        })),
    ),
  ];
}
