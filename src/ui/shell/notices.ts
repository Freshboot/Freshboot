import type { TFunction } from "i18next";
import { isOpen } from "@/lib/machines";
import { daysLeft } from "@/lib/systems";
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
        // Also a failed rebuild of one that is still there.
        .filter((host) => host.error && !host.build)
        .map((host) => ({
          id: `system:${system.id}:${host.id}`,
          text: t("notices.buildFailed", {
            system: system.name,
            host: host.name,
          }),
          path: `/systems/${system.id}`,
        })),
    ),
    // It is built again on its own before this, so here something is wrong.
    ...(systems ?? []).flatMap((system) =>
      system.hosts.flatMap((host) => {
        const count = host.expiresAt ? daysLeft(host.expiresAt) : Infinity;
        if (count >= 14) return [];
        return {
          id: `evaluation:${system.id}:${host.id}`,
          text: t("notices.evaluation", {
            system: system.name,
            host: host.name,
            count,
          }),
          path: `/systems/${system.id}`,
        };
      }),
    ),
    ...(systems ?? [])
      .filter(
        ({ supportEndsAt, hosts }) =>
          supportEndsAt &&
          Date.parse(supportEndsAt) < Date.now() &&
          hosts.some((host) => host.state === "ready"),
      )
      .map((system) => ({
        id: `support:${system.id}`,
        text: t("notices.supportEnded", { system: system.name }),
        path: `/systems/${system.id}`,
      })),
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
