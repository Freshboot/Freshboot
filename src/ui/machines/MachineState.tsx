import { useTranslation } from "react-i18next";
import { Button } from "@/components/button";
import { StatusDot } from "@/components/status";
import { useNow } from "@/hooks/use-now";
import { formatDuration, formatTime } from "@/lib/format";
import {
  isBusy,
  machineText,
  machineTone,
  type MachineLook,
} from "@/lib/machines";
import type { Machine } from "@/types/tests";

/** How long it takes already, how long opening took, or since when it is so. */
function StateTime({ machine }: { machine: MachineLook }) {
  const { t } = useTranslation();
  const { state } = machine;
  const busy = isBusy(machine);
  const now = useNow(busy);
  if (busy) return formatDuration(Math.max(0, now - Date.parse(state.at)));
  if (state.state === "ready" && state.timing) {
    return t("machine.readyIn", {
      time: formatDuration(state.timing.totalMs),
    });
  }
  return formatTime(state.at);
}

/** The state of a machine in words, with its real time. */
export function MachineStateLine({ machine }: { machine: MachineLook }) {
  const { t } = useTranslation();
  return (
    <span className="flex min-w-0 items-center gap-2" data-slot="machine-state">
      <StatusDot tone={machineTone(machine)} />
      <span role="status" className="min-w-0 truncate">
        {machineText(t, machine)}
      </span>
      <span className="shrink-0 text-small tabular-nums text-fg-dim">
        <StateTime machine={machine} />
      </span>
    </span>
  );
}

/** Says that a machine closes soon, with one click to keep it. */
export function ClosingSoon({
  machine,
  onExtend,
  busy,
}: {
  machine: Pick<Machine, "closingSoon">;
  /** Missing for people who only watch. */
  onExtend?: () => void;
  busy: boolean;
}) {
  const { t } = useTranslation();
  const { closingSoon } = machine;
  const now = useNow(closingSoon !== null);
  if (!closingSoon) return null;
  const seconds = Math.max(
    0,
    Math.round((Date.parse(closingSoon.at) - now) / 1000),
  );
  const time = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
  return (
    <div role="alert" className="flex min-w-0 items-center gap-2">
      <StatusDot tone="warn" />
      <span className="min-w-0 flex-1">
        {t(`machine.closingSoon.${closingSoon.reason}`)}{" "}
        <span aria-hidden className="tabular-nums">
          {time}
        </span>
      </span>
      {onExtend && (
        <Button busy={busy} onClick={onExtend}>
          {t("machine.keepOpen")}
        </Button>
      )}
    </div>
  );
}
