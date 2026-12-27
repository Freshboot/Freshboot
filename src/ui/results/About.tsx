import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import { formatSize } from "@/lib/format";
import { dateTime } from "@/lib/time";
import type { Machine, Test } from "@/types/tests";

function networkText(t: TFunction, { mode, conditions }: Machine["network"]) {
  const parts = [t(`about.network.${mode}`)];
  if (conditions.offline) parts.push(t("about.network.off"));
  if (conditions.delayMs) {
    parts.push(t("about.delay", { ms: conditions.delayMs }));
  }
  if (conditions.downKbps) {
    parts.push(t("about.down", { kbps: conditions.downKbps }));
  }
  if (conditions.upKbps) {
    parts.push(t("about.up", { kbps: conditions.upKbps }));
  }
  if (conditions.lossPercent) {
    parts.push(t("about.loss", { percent: conditions.lossPercent }));
  }
  return parts.join(", ");
}

/** What was tested, on what, by whom and when. It stays after the machine. */
export function About({ test, machine }: { test: Test; machine: Machine }) {
  const { t } = useTranslation();
  const { app, mark } = machine;
  const unknown = t("about.unknown");
  const facts: [string, string | null][] = [
    [t("about.app"), app && app.name],
    [t("about.version"), app && (app.version ?? unknown)],
    [t("about.build"), app && `#${app.build}`],
    [t("about.file"), app?.file ?? null],
    [t("about.size"), app?.size == null ? null : formatSize(app.size)],
    [t("about.sha256"), app?.sha256 ?? null],
    [t("about.url"), app?.url ?? null],
    [t("about.system"), machine.system.name],
    [t("about.systemVersion"), machine.system.version],
    [
      t("about.built"),
      machine.systemBuiltAt ? dateTime(machine.systemBuiltAt) : unknown,
    ],
    [t("about.host"), machine.hostName ?? unknown],
    [
      t("about.hardware"),
      t("about.cores", {
        count: machine.size.cpus,
        memory: formatSize(machine.size.memoryMb * 1024 * 1024),
      }),
    ],
    [t("about.networkTitle"), networkText(t, machine.network)],
    [t("about.person"), test.ownerName ?? unknown],
    [t("about.opened"), dateTime(machine.createdAt)],
    [t("about.closed"), machine.endedAt && dateTime(machine.endedAt)],
    [t("about.comment"), mark?.comment || null],
  ];
  return (
    // Focusable, so the keyboard can scroll it.
    <dl tabIndex={0} className="flex flex-col gap-3 p-3">
      {facts.map(
        ([label, value]) =>
          value !== null && (
            <div key={label} className="flex min-w-0 flex-col">
              <dt className="text-small text-fg-dim">{label}</dt>
              <dd className="whitespace-pre-wrap break-all">{value}</dd>
            </div>
          ),
      )}
    </dl>
  );
}
