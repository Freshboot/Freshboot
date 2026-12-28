import { useState } from "react";
import { useTranslation } from "react-i18next";
import { ChangesView } from "@/changes/ChangesView";
import { Button } from "@/components/button";
import { EmptyState } from "@/components/empty-state";
import { Meter } from "@/components/meter";
import { Pane } from "@/components/pane";
import { Card } from "@/components/card";
import { SystemIcon } from "@/components/system-icon";
import { ViewTabs } from "@/components/view-tabs";
import { hasScreen, machineReason, machineText } from "@/lib/machines";
import { navigate } from "@/lib/router";
import { MachineScreen } from "@/machine-screen/MachineScreen";
import { MachineThumbnail } from "@/machine-screen/MachineThumbnail";
import { KeptPicture } from "@/machines/KeptPicture";
import { ClosingSoon, MachineStateLine } from "@/machines/MachineState";
import { WhatHappened } from "@/machines/WhatHappened";
import { SharedSites } from "@/network/SharedSites";
import { filesOf } from "@/results/files";
import { LogView } from "@/results/LogView";
import { Recording } from "@/results/Recording";
import { Screenshots } from "@/results/Screenshots";
import type { Shared, SharedMachine, SharePart } from "@/types/share";

/** A result link shows what is kept, also while the machine still runs. */
const isLive = (shared: Shared, machine: SharedMachine) =>
  shared.kind !== "result" && machine.state.state !== "closed";

/** What the link shows of a machine that is closed. */
function Kept({ shared, machine }: { shared: Shared; machine: SharedMachine }) {
  const { t } = useTranslation();
  const { shows, files } = shared;
  const of = (kind: Shared["files"][number]["kind"]) =>
    filesOf(files, machine.id, kind);
  const count: Record<SharePart, number> = {
    screenshots: of("screenshot").length,
    video: of("recording").length,
    logs: of("log").length,
    changes: of("changes").length,
    // Not a file, it is asked for when it is shown.
    sites: 0,
  };
  const [chosen, setChosen] = useState<SharePart | null>(null);
  const shown = chosen ?? shows.find((part) => count[part]) ?? shows[0];
  const why = machineReason(t, machine);
  const closed = machine.state.state === "closed";
  if (!shown) {
    return (
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center">
        <EmptyState
          title={closed ? t("machine.closedTitle") : machineText(t, machine)}
          hint={why ?? undefined}
        />
      </div>
    );
  }
  const log = of("log").at(-1);
  return (
    <>
      <div className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2">
        <ViewTabs
          label={t("closed.show")}
          tabs={shows.map((part) => ({
            id: part,
            label: t(`share.part.${part}`),
          }))}
          value={shown}
          onChange={setChosen}
        />
        {closed && (
          <p className="min-w-0 break-words text-fg-dim">
            {[t("machine.closedTitle"), ...(why ? [why] : [])].join(" | ")}
          </p>
        )}
      </div>
      <Pane edge="top" className="flex min-h-0 flex-1 flex-col">
        {shown === "screenshots" && shared.test && (
          <Screenshots
            test={shared.test}
            machines={[machine]}
            files={files}
            canChange={false}
          />
        )}
        {shown === "video" && (
          <Recording
            machine={machine}
            recordings={of("recording")}
            canCut={false}
          />
        )}
        {shown === "logs" &&
          (log ? (
            <div className="flex h-full min-h-0 flex-col gap-2 p-3">
              <WhatHappened machine={machine} />
              <LogView
                key={log.id}
                id={log.id}
                machine={machine.id}
                name={machine.system.name}
              />
            </div>
          ) : (
            <EmptyState title={t("logs.none")} />
          ))}
        {shown === "changes" && (
          <ChangesView
            files={of("changes")}
            empty={<EmptyState title={t("share.noChanges")} />}
          />
        )}
        {shown === "sites" && (
          <SharedSites share={shared.id} machine={machine.id} />
        )}
      </Pane>
    </>
  );
}

/** One machine in the whole page: its screen, or what is left of it. */
export function SharedMachineView({
  shared,
  machine,
  name,
  onClose,
}: {
  shared: Shared;
  machine: SharedMachine;
  name: string;
  /** Back to the others, when there are some. */
  onClose?: () => void;
}) {
  const { t } = useTranslation();
  if (!isLive(shared, machine))
    return <Kept shared={shared} machine={machine} />;
  if (!hasScreen(machine)) {
    return (
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center overflow-y-auto">
        <EmptyState
          title={machineText(t, machine)}
          hint={machineReason(t, machine) ?? undefined}
          action={
            onClose && (
              <Button onClick={onClose}>{t("machine.backToTest")}</Button>
            )
          }
        />
      </div>
    );
  }
  const { closingSoon, progress } = machine;
  // The desktop alone does not say that the app is still on its way.
  const tells = !["ready", "opened"].includes(machine.state.state);
  const reason = machineReason(t, machine);
  return (
    <>
      {(closingSoon || tells) && (
        <div className="flex min-h-action-row shrink-0 flex-col justify-center gap-1 px-3 py-1">
          {closingSoon && <ClosingSoon machine={machine} busy={false} />}
          {tells && <MachineStateLine machine={machine} />}
          {tells && progress?.percent !== undefined && (
            <Meter percent={progress.percent} fill="accent" />
          )}
          {tells && reason && (
            <p className="line-clamp-2 break-words text-small text-fg-dim">
              {reason}
            </p>
          )}
        </div>
      )}
      <Pane
        edge={closingSoon || tells ? "top" : "none"}
        className="relative flex min-h-0 flex-1 flex-col"
      >
        <MachineScreen
          key={machine.id}
          machine={machine}
          name={name}
          share={shared.id}
          // Someone else's machine is only used after a click.
          control={shared.kind === "fresh"}
          onClose={onClose}
        />
      </Pane>
    </>
  );
}

/** One machine on the wall of a shared test. */
export function SharedMachineCard({
  shared,
  machine,
  name,
  width,
  height,
}: {
  shared: Shared;
  machine: SharedMachine;
  name: string;
  width?: number;
  height: number;
}) {
  const { t } = useTranslation();
  const { progress } = machine;
  const reason = machineReason(t, machine);
  return (
    <Card
      role="group"
      aria-label={name}
      data-machine={machine.id}
      data-state={machine.state.state}
      icon={<SystemIcon system={machine.system} />}
      title={name}
      titleAs="h2"
      flush
      scroll={false}
      style={{ width: width ?? "100%", height }}
      className="shrink-0"
    >
      <Pane className="flex flex-1 flex-col">
        <button
          type="button"
          aria-label={t("machine.openNamed", { name })}
          onClick={() => navigate(`/s/${shared.id}/${machine.id}`)}
          className="relative flex min-h-0 w-full flex-1 items-center justify-center overflow-hidden"
        >
          {!isLive(shared, machine) ? (
            <KeptPicture
              name={name}
              files={shared.files.filter((file) => file.machine === machine.id)}
            />
          ) : hasScreen(machine) ? (
            <MachineThumbnail
              machine={machine.id}
              share={shared.id}
              name={name}
            />
          ) : (
            <span className="p-3 text-fg-dim">{machineText(t, machine)}</span>
          )}
        </button>
      </Pane>
      <Pane
        area="frame"
        edge="top"
        className="flex shrink-0 flex-col gap-1 px-3 py-1"
      >
        <MachineStateLine machine={machine} />
        {progress?.percent !== undefined && (
          <Meter percent={progress.percent} fill="accent" />
        )}
        {reason && (
          <p
            className="line-clamp-2 break-words text-small text-fg-dim"
            title={reason}
          >
            {reason}
          </p>
        )}
      </Pane>
    </Card>
  );
}
