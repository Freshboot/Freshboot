import { useTranslation } from "react-i18next";
import { Button, IconButton } from "@/components/button";
import { Card } from "@/components/card";
import { DropZone } from "@/components/drop-zone";
import { DeviceCameraIcon, LogIcon, UndoIcon, XIcon } from "@/components/icons";
import { Meter } from "@/components/meter";
import { Pane } from "@/components/pane";
import { RowContextMenu, RowMenuButton } from "@/components/row-actions";
import { SystemIcon } from "@/components/system-icon";
import { hasScreen, machineReason, machineText } from "@/lib/machines";
import { useManyHosts } from "@/lib/systems";
import { MachineThumbnail } from "@/machine-screen/MachineThumbnail";
import { hasKept } from "@/results/files";
import { MarkBadge } from "@/results/Mark";
import { NetworkMark } from "@/network/NetworkMark";
import type { KeptFile, Machine } from "@/types/tests";
import { showDetails } from "./details";
import { ClosingSoon, MachineStateLine } from "./MachineState";
import { KeptPicture } from "./KeptPicture";
import { useMachineActions } from "./use-machine-actions";

/** One machine on the wall: its live picture, its state and what to do. */
export function MachineCard({
  machine,
  name,
  canChange,
  onFiles,
  files,
  width,
  height,
}: {
  machine: Machine;
  /** Tells two machines of the same system apart. */
  name: string;
  canChange: boolean;
  onFiles: (machine: Machine, files: File[]) => void;
  /** What is kept of this machine, oldest first. */
  files: KeptFile[];
  width?: number;
  height: number;
}) {
  const { t } = useTranslation();
  const actions = useMachineActions(machine, { canChange, onFiles });
  const { doing, usable, over } = actions;
  const { state, progress } = machine;
  const reason = machineReason(t, machine);
  const manyHosts = useManyHosts();
  const failed = state.state === "failed" || state.state === "no_window";
  const closed = state.state === "closed";
  // A narrow card, and any card on a phone, keeps its buttons in the menu.
  const wide = width !== undefined && width >= 340;
  // A large card, or one on a sharp display, gets a sharper picture. It is a new
  // connection each time.
  const sharpness =
    width !== undefined && width * devicePixelRatio > 600 ? 960 : 480;
  const seeLog = () => {
    showDetails(usable ? "logs" : "activity");
    actions.open();
  };
  return (
    <RowContextMenu actions={actions.menu}>
      <Card
        role="group"
        aria-label={name}
        data-machine={machine.id}
        data-state={state.state}
        icon={<SystemIcon system={machine.system} />}
        title={name}
        titleAs="h2"
        flush
        scroll={false}
        style={{ width: width ?? "100%", height }}
        className="shrink-0"
        actions={
          <>
            {canChange && !over && wide && (
              <>
                <IconButton
                  label={t("machine.screenshot")}
                  busy={doing === "screenshot"}
                  disabled={!usable}
                  onClick={() => void actions.screenshot()}
                >
                  <DeviceCameraIcon />
                </IconButton>
                <IconButton
                  label={t("machine.wipe")}
                  busy={doing === "wipe"}
                  disabled={!usable}
                  onClick={() => void actions.wipe()}
                >
                  <UndoIcon />
                </IconButton>
                <IconButton
                  label={t("machine.close")}
                  busy={doing === "close"}
                  onClick={() => void actions.close()}
                >
                  <XIcon />
                </IconButton>
              </>
            )}
            <RowMenuButton actions={actions.menu} />
          </>
        }
      >
        <Pane className="flex flex-1 flex-col">
          <DropZone
            onFiles={usable ? (files) => onFiles(machine, files) : undefined}
            className="flex min-h-0 flex-1 flex-col"
          >
            <button
              type="button"
              aria-label={
                closed && !hasScreen(machine) && !hasKept(files)
                  ? t("closed.openEmpty", { name })
                  : t("machine.openNamed", { name })
              }
              onClick={actions.open}
              className="relative flex min-h-0 w-full flex-1 items-center justify-center overflow-hidden"
            >
              {hasScreen(machine) ? (
                <MachineThumbnail
                  key={sharpness}
                  machine={machine.id}
                  name={name}
                  width={sharpness}
                />
              ) : closed ? (
                <KeptPicture name={name} files={files} />
              ) : (
                <span className="p-3 text-fg-dim">
                  {machineText(t, machine)}
                </span>
              )}
            </button>
          </DropZone>
        </Pane>
        <Pane
          area="frame"
          edge="top"
          className="flex shrink-0 flex-col gap-1 px-3 py-1"
        >
          <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-2 gap-y-1">
            <MachineStateLine machine={machine} />
            <NetworkMark machine={machine} />
            {manyHosts && machine.host && (
              <span className="min-w-short-field flex-1 truncate text-end text-small text-fg-dim">
                {machine.host.name}
              </span>
            )}
            {(closed || machine.mark) && <MarkBadge mark={machine.mark} />}
          </div>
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
          {(failed || over) && (
            <span>
              <Button onClick={seeLog}>
                <LogIcon />
                {t("machine.seeLog")}
              </Button>
            </span>
          )}
          <ClosingSoon
            machine={machine}
            busy={doing === "extend"}
            onExtend={usable ? () => void actions.extend() : undefined}
          />
        </Pane>
      </Card>
    </RowContextMenu>
  );
}
