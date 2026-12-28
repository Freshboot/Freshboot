import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/button";
import { ErrorLine } from "@/components/form-row";
import { StatusDot, type StatusTone } from "@/components/status";
import { formatDuration, formatTime } from "@/lib/format";
import { machineReason, machineText, machineTone } from "@/lib/machines";
import { Waiting } from "@/pages/Waiting";
import type {
  Machine,
  OperationNews,
  OperationState,
  TimelineEntry,
} from "@/types/tests";
import { useTimeline } from "./use-timeline";

const OPERATION_TONES: Record<OperationState, StatusTone> = {
  running: "info",
  done: "ok",
  failed: "bad",
  timed_out: "bad",
  not_supported: "warn",
  cancelled: "idle",
  unknown: "warn",
};

const operationName = (t: TFunction, { kind, subject }: OperationNews) =>
  t(`activity.kind.${kind}`, { name: subject });

/** What one entry says: a title, more about it, and how it looks. */
function tell(t: TFunction, machine: Machine, entry: TimelineEntry) {
  const { what, state, operation, message } = entry;
  if (what === "state" && state) {
    const then = { ...machine, state, lost: false, progress: null };
    const window =
      state.state === "opened"
        ? t("activity.window", { title: state.window.title })
        : null;
    return {
      title: machineText(t, then),
      more: window ?? machineReason(t, { ...then, failure: null }),
      tone: machineTone(then),
    };
  }
  if (what === "operation" && operation) {
    return {
      title: operationName(t, operation),
      more:
        operation.state === "done"
          ? null
          : (operation.error?.message ?? t(`operations.${operation.state}`)),
      tone: OPERATION_TONES[operation.state],
    };
  }
  const tone: StatusTone =
    what === "missing" ? "bad" : what === "lost" ? "warn" : "idle";
  if (what === "state" || what === "operation") return null;
  return { title: t(`activity.${what}`), more: message, tone };
}

/** Shorter reads as "took 0s". */
const WORTH_SAYING_MS = 50;

/** The operation beside these says the same and how it went. */
const doubled = ({ state }: TimelineEntry) =>
  state !== null && ["copying", "installing", "opening"].includes(state.state);

/** Everything that happened to a machine, with real times. */
export function Activity({
  machine,
  onPick,
}: {
  machine: Machine;
  /** Shows that moment in the video and the log of a closed machine. */
  onPick?: (at: string) => void;
}) {
  const { t } = useTranslation();
  const { entries, error } = useTimeline(machine.test, machine.id);
  if (!entries) return <Waiting error={error} />;
  const shown = entries.filter((entry) => !doubled(entry));
  return (
    <>
      {error && <ErrorLine className="p-3">{error}</ErrorLine>}
      <ol
        aria-label={t("details.tabs.activity")}
        className="flex flex-col gap-3 p-3"
      >
        {shown.map((entry) => {
          const said = tell(t, machine, entry);
          if (!said) return null;
          const took =
            entry.endedAt && entry.endedAt !== entry.at
              ? Date.parse(entry.endedAt) - Date.parse(entry.at)
              : 0;
          const extra = [
            ...(entry.by
              ? [
                  entry.agent
                    ? t("activity.byAgent", {
                        name: entry.by.name,
                        agent: entry.agent,
                      })
                    : t("activity.by", { name: entry.by.name }),
                ]
              : []),
            ...(took >= WORTH_SAYING_MS
              ? [t("activity.took", { time: formatDuration(took) })]
              : []),
          ];
          return (
            <li key={entry.id} className="flex min-w-0 gap-2">
              <span className="flex h-icon shrink-0 items-center">
                <StatusDot tone={said.tone} />
              </span>
              <div className="flex min-w-0 flex-1 flex-col">
                <p className="break-words">{said.title}</p>
                {said.more && (
                  <p className="whitespace-pre-wrap break-words text-small text-fg-dim">
                    {said.more}
                  </p>
                )}
                {extra.length > 0 && (
                  <p className="text-small text-fg-dim">{extra.join(" | ")}</p>
                )}
              </div>
              {onPick ? (
                <Button
                  variant="link"
                  aria-label={t("activity.jump", {
                    time: formatTime(entry.at),
                  })}
                  onClick={() => onPick(entry.at)}
                  className="shrink-0 self-start text-small tabular-nums"
                >
                  {formatTime(entry.at)}
                </Button>
              ) : (
                <time
                  dateTime={entry.at}
                  className="shrink-0 text-small tabular-nums text-fg-dim"
                >
                  {formatTime(entry.at)}
                </time>
              )}
            </li>
          );
        })}
      </ol>
      {!shown.length && (
        <p className="px-3 text-fg-dim">{t("activity.empty")}</p>
      )}
    </>
  );
}
