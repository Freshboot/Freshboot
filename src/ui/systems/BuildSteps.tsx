import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { CheckIcon, DotFillIcon } from "@/components/icons";
import { JobProgress } from "@/components/job-progress";
import { useNow } from "@/hooks/use-now";
import { formatDuration } from "@/lib/format";
import { cn } from "@/lib/utils";
import type { BuildProgress } from "@/types/systems";

interface Sample {
  step: number;
  percent: number;
  at: number;
}

/**
 * How much longer the current step takes, from how fast it went so far on this
 * host. Null until enough was seen.
 */
function useLeft(step: number, percent: number | undefined): number | null {
  const [seen, setSeen] = useState<{ first: Sample; last: Sample } | null>(
    null,
  );
  useEffect(() => {
    if (percent === undefined) return setSeen(null);
    const sample = { step, percent, at: Date.now() };
    setSeen((before) => ({
      first:
        before && before.first.step === step && percent >= before.last.percent
          ? before.first
          : sample,
      last: sample,
    }));
  }, [step, percent]);
  if (!seen || seen.last.step !== step) return null;
  const gained = seen.last.percent - seen.first.percent;
  const ms = seen.last.at - seen.first.at;
  if (gained < 2 || ms < 5000) return null;
  return (ms / gained) * (100 - seen.last.percent);
}

/** The steps of a running build, how far it is and how long it takes. */
export function BuildSteps({ build }: { build: BuildProgress }) {
  const { t } = useTranslation();
  const now = useNow(true);
  const left = useLeft(build.number, build.percent);
  const steps = build.plan?.length === build.steps ? build.plan : null;
  return (
    <div className="flex flex-col gap-3">
      {steps && (
        <ol className="flex flex-col gap-1">
          {steps.map((step, at) => {
            const done = at + 1 < build.number;
            const current = at + 1 === build.number;
            return (
              <li
                key={at}
                aria-current={current ? "step" : undefined}
                className={cn(
                  "flex items-center gap-2 [&>svg]:size-icon [&>svg]:shrink-0",
                  current ? "font-strong" : "text-fg-dim",
                )}
              >
                {done ? (
                  <CheckIcon aria-label={t("build.stepDone")} />
                ) : current ? (
                  <DotFillIcon className="text-accent" />
                ) : (
                  <span aria-hidden className="size-icon shrink-0" />
                )}
                <span className="min-w-0">{step}</span>
              </li>
            );
          })}
        </ol>
      )}
      <div className="flex flex-col gap-1">
        <p role="status">
          {t("build.step", {
            number: build.number,
            steps: build.steps,
            message: build.message,
          })}
        </p>
        <JobProgress percent={build.percent ?? null} label={build.message} />
        <p className="text-small text-fg-dim">
          {[
            t("build.time", {
              time: formatDuration(
                Math.max(0, now - Date.parse(build.startedAt)),
              ),
            }),
            ...(left === null
              ? []
              : [t("build.left", { time: formatDuration(left) })]),
          ].join(" | ")}
        </p>
      </div>
    </div>
  );
}
