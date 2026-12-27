import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { z } from "zod";
import { Button, IconButton } from "@/components/button";
import { EmptyState } from "@/components/empty-state";
import { ErrorLine } from "@/components/form-row";
import { DownloadIcon, LogIcon } from "@/components/icons";
import { CodePreview } from "@/components/pane";
import { Select } from "@/components/select";
import { useLoad } from "@/data/use-load";
import { errorText } from "@/lib/errors";
import { formatTime } from "@/lib/format";
import { Waiting } from "@/pages/Waiting";
import { KeptFile, type Machine } from "@/types/tests";
import { readLog, type LogLine } from "./log-lines";
import { act, operationProblem } from "./send-files";
import { artifactUrl, download } from "./use-machine-actions";

const Kept = z.object({ items: z.array(KeptFile) });

/** The most lines that are drawn, or the page gets slow. */
const MOST_LINES = 2000;

const COLOR: Record<LogLine["level"], string | undefined> = {
  debug: "text-fg-dim",
  info: undefined,
  warning: "text-warn",
  error: "text-error",
};

function useLines(id: string | undefined) {
  const [loaded, setLoaded] = useState<{ id: string; lines: LogLine[] }>();
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!id) return;
    const load = new AbortController();
    setError(null);
    fetch(artifactUrl(id), { signal: load.signal })
      .then((response) => {
        if (!response.ok) throw new Error(response.statusText);
        return response.text();
      })
      .then(
        (text) => setLoaded({ id, lines: readLog(text) }),
        (problem: Error) => {
          if (!load.signal.aborted) setError(problem.message);
        },
      );
    return () => load.abort();
  }, [id]);
  return { lines: loaded?.id === id ? loaded?.lines : undefined, error };
}

/** The newest logs of a machine, and a way to get new ones while it runs. */
export function MachineLogs({
  machine,
  canCollect,
}: {
  machine: Machine;
  canCollect: boolean;
}) {
  const { t } = useTranslation();
  const kept = useLoad(`/tests/${machine.test}/artifacts`, Kept, [
    "operation.changed",
  ]);
  const newest = kept.data?.items
    .filter((file) => file.machine === machine.id && file.kind === "log")
    .at(-1);
  const { lines, error } = useLines(newest?.id);
  const [show, setShow] = useState<"all" | "problems">("all");
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);

  const collect = useCallback(async () => {
    setBusy(true);
    setFailed(null);
    try {
      setFailed(operationProblem(t, await act(machine.id, "logs")));
    } catch (problem) {
      setFailed(errorText(t, problem));
    }
    setBusy(false);
  }, [machine.id, t]);

  // Whoever opens this wants to see logs, so the first ones come by themselves.
  const missing = kept.data !== null && !newest;
  useEffect(() => {
    if (missing && canCollect) void collect();
  }, [missing, canCollect, collect]);

  const problem = failed ?? error ?? kept.error;
  const shown = lines?.filter(
    ({ level }) => show === "all" || level === "warning" || level === "error",
  );
  return (
    <div className="flex h-full min-h-0 flex-col gap-2 p-3">
      <div className="flex shrink-0 flex-wrap items-center gap-2">
        {canCollect && (
          <Button busy={busy} onClick={() => void collect()}>
            <LogIcon />
            {t("logs.collect")}
          </Button>
        )}
        {newest && (
          <span className="ms-auto flex min-w-0 items-center gap-1">
            <Select
              aria-label={t("logs.level")}
              value={show}
              onValueChange={(next) => setShow(next as typeof show)}
              options={[
                { value: "all", label: t("logs.all") },
                { value: "problems", label: t("logs.problems") },
              ]}
            />
            <IconButton
              label={t("logs.download")}
              onClick={() => download(artifactUrl(newest.id))}
            >
              <DownloadIcon />
            </IconButton>
          </span>
        )}
      </div>
      {problem && <ErrorLine>{problem}</ErrorLine>}
      {newest ? (
        shown ? (
          <>
            <p className="shrink-0 text-small text-fg-dim">
              {[
                t("logs.at", { time: formatTime(newest.at) }),
                ...(shown.length > MOST_LINES
                  ? [t("logs.onlyLast", { count: MOST_LINES })]
                  : []),
              ].join(" | ")}
            </p>
            {shown.length ? (
              <CodePreview
                aria-label={t("logs.label", { name: machine.system.name })}
                className="max-h-none min-h-0 flex-1"
              >
                {shown.slice(-MOST_LINES).map((line, at) => (
                  <div key={at} className={COLOR[line.level]}>
                    {line.at && `${formatTime(line.at)} `}
                    {line.source}: {line.text}
                  </div>
                ))}
              </CodePreview>
            ) : (
              <EmptyState title={t("logs.empty")} />
            )}
          </>
        ) : (
          !error && <Waiting error={null} />
        )
      ) : kept.data ? (
        !busy && <EmptyState title={t("logs.none")} hint={t("logs.noneHint")} />
      ) : (
        !kept.error && <Waiting error={null} />
      )}
    </div>
  );
}
