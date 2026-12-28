import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { MachineChanges } from "@/changes/MachineChanges";
import { Pane } from "@/components/pane";
import { ViewTabs } from "@/components/view-tabs";
import { createStore } from "@/data/store";
import { machineReason } from "@/lib/machines";
import { MachineLogs } from "@/machines/MachineLogs";
import { useTimeline } from "@/machines/use-timeline";
import type { Machine, Test } from "@/types/tests";
import { filesOf, useFiles } from "./files";
import { picked } from "./moment";
import { Recording } from "./Recording";
import { Screenshots } from "./Screenshots";

type View = "video" | "screenshots" | "logs" | "changes";

/** The view stays as it is between machines. Null picks what there is. */
const chosen = createStore<{ view: View | null }>({ view: null });

/** What is left of a closed machine, where its screen was. */
export function ClosedMachine({
  test,
  machine,
  canChange,
}: {
  test: Test;
  machine: Machine;
  canChange: boolean;
}) {
  const { t } = useTranslation();
  const { files } = useFiles(test.id);
  const { entries } = useTimeline(test.id, machine.id);
  const recordings = files && filesOf(files, machine.id, "recording");
  const shots = files && filesOf(files, machine.id, "screenshot");
  const view = chosen.use((state) => state.view);
  const shown: View =
    view ??
    (recordings?.length ? "video" : shots?.length ? "screenshots" : "logs");

  // A time picked in the timeline shows in the video, or else in the log.
  const { machine: of, turn } = picked.use((state) => state);
  const [seen, setSeen] = useState(turn);
  const hasVideo = !!recordings?.length;
  useEffect(() => {
    if (of !== machine.id || turn === seen) return;
    setSeen(turn);
    if (shown === "screenshots" || shown === "changes") {
      chosen.set({ view: hasVideo ? "video" : "logs" });
    }
  }, [of, turn, seen, shown, hasVideo, machine.id]);

  const ending = entries?.findLast(({ state }) => state?.state === "closing");
  const why =
    machineReason(t, machine) ??
    (ending?.state?.state === "closing"
      ? t(`machine.closes.${ending.state.reason}`)
      : null);
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2">
        <ViewTabs
          label={t("closed.show")}
          tabs={[
            { id: "video", label: t("closed.video") },
            {
              id: "screenshots",
              label: t("closed.screenshots"),
              count: shots?.length,
            },
            { id: "logs", label: t("closed.logs") },
            { id: "changes", label: t("closed.changes") },
          ]}
          value={shown}
          onChange={(next) => chosen.set({ view: next })}
        />
        <p className="min-w-0 break-words text-fg-dim">
          {[t("machine.closedTitle"), ...(why ? [why] : [])].join(" | ")}
        </p>
      </div>
      <Pane edge="top" className="flex min-h-0 flex-1 flex-col">
        {shown === "video" && (
          <Recording
            machine={machine}
            recordings={recordings}
            entries={entries ?? []}
          />
        )}
        {shown === "screenshots" && (
          <Screenshots
            test={test}
            machines={[machine]}
            files={files}
            canChange={canChange}
          />
        )}
        {shown === "changes" && (
          <MachineChanges machine={machine} canLook={false} />
        )}
        {shown === "logs" && (
          <MachineLogs machine={machine} canCollect={false} />
        )}
      </Pane>
    </div>
  );
}
