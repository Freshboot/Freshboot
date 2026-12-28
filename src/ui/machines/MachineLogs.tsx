import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/button";
import { EmptyState } from "@/components/empty-state";
import { ErrorLine } from "@/components/form-row";
import { LogIcon } from "@/components/icons";
import { Select } from "@/components/select";
import { errorText } from "@/lib/errors";
import { formatTime } from "@/lib/format";
import { Waiting } from "@/pages/Waiting";
import { filesOf, useFiles } from "@/results/files";
import { LogView } from "@/results/LogView";
import type { Machine } from "@/types/tests";
import { act, operationProblem } from "./send-files";
import { WhatHappened } from "./WhatHappened";

/** The logs of a machine, and a way to get new ones while it runs. */
export function MachineLogs({
  machine,
  canCollect,
}: {
  machine: Machine;
  canCollect: boolean;
}) {
  const { t } = useTranslation();
  const kept = useFiles(machine.test);
  const logs = kept.files && filesOf(kept.files, machine.id, "log");
  const newest = logs?.at(-1);
  const [chosen, setChosen] = useState<string | null>(null);
  const log = logs?.find((file) => file.id === chosen) ?? newest;
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);

  const collect = useCallback(async () => {
    setBusy(true);
    setFailed(null);
    try {
      setFailed(operationProblem(t, await act(machine.id, "logs")));
      setChosen(null);
    } catch (problem) {
      setFailed(errorText(t, problem));
    }
    setBusy(false);
  }, [machine.id, t]);

  // Whoever opens this wants to see logs, so the first ones come by themselves.
  const missing = logs !== null && !newest;
  useEffect(() => {
    if (missing && canCollect) void collect();
  }, [missing, canCollect, collect]);

  const problem = failed ?? kept.error;
  return (
    <div className="flex h-full min-h-0 flex-col gap-2 p-3">
      {(canCollect || (logs?.length ?? 0) > 1) && (
        <div className="flex shrink-0 flex-wrap items-center gap-2">
          {canCollect && (
            <Button busy={busy} onClick={() => void collect()}>
              <LogIcon />
              {t("logs.collect")}
            </Button>
          )}
          {logs && logs.length > 1 && (
            <Select
              className="ms-auto"
              aria-label={t("logs.which")}
              value={log?.id}
              onValueChange={setChosen}
              options={logs.map((file) => ({
                value: file.id,
                label: t("logs.at", { time: formatTime(file.at) }),
              }))}
            />
          )}
        </div>
      )}
      <WhatHappened machine={machine} />
      {problem && <ErrorLine>{problem}</ErrorLine>}
      {log ? (
        <LogView
          key={log.id}
          id={log.id}
          machine={machine.id}
          name={machine.system.name}
        />
      ) : logs ? (
        !busy && <EmptyState title={t("logs.none")} hint={t("logs.noneHint")} />
      ) : (
        !kept.error && <Waiting error={null} />
      )}
    </div>
  );
}
