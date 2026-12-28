import { useTranslation } from "react-i18next";
import { EmptyState } from "@/components/empty-state";
import { SideList } from "@/components/layouts/layouts";
import { Pane } from "@/components/pane";
import { ViewTabs } from "@/components/view-tabs";
import { MachineChanges } from "@/changes/MachineChanges";
import { About } from "@/results/About";
import { pick } from "@/results/moment";
import { MachineNetwork } from "@/network/MachineNetwork";
import { Notes } from "@/results/Notes";
import type { Machine, Test } from "@/types/tests";
import { Activity } from "./Activity";
import { details, type DetailsTab } from "./details";
import { MachineApp } from "./MachineApp";
import { MachineFiles } from "./MachineFiles";
import { MachineLogs } from "./MachineLogs";

/**
 * The list beside the screen: what happened, files, logs, the app, what it
 * changed, the network and notes.
 * A closed machine has its facts there instead of what needed it to run.
 */
export function MachineDetails({
  test,
  machine,
  usable,
  canChange,
  onFiles,
}: {
  test: Test;
  machine: Machine;
  /** It runs and this person may use it. */
  usable: boolean;
  canChange: boolean;
  onFiles: (files: File[]) => void;
}) {
  const { t } = useTranslation();
  const { open, tab } = details.use((state) => state);
  const closed = machine.state.state === "closed";
  // Who only watches sees what is kept, not what is on the machine.
  const tabs: DetailsTab[] = closed
    ? ["activity", "network", "notes", "about"]
    : canChange
      ? [
          "activity",
          "files",
          "logs",
          "app",
          "changes",
          "network",
          "notes",
          "about",
        ]
      : ["activity", "logs", "changes", "network", "notes", "about"];
  const shown = tabs.includes(tab) ? tab : "activity";
  const body = {
    activity: () => (
      <Activity
        machine={machine}
        onPick={closed ? (at) => pick(machine.id, at) : undefined}
      />
    ),
    logs: () => <MachineLogs machine={machine} canCollect={usable} />,
    files: () => <MachineFiles machine={machine} onFiles={onFiles} />,
    app: () => <MachineApp test={test} machine={machine} onFiles={onFiles} />,
    changes: () => <MachineChanges machine={machine} canLook={usable} />,
    network: () => (
      <MachineNetwork test={test} machine={machine} canChange={canChange} />
    ),
    notes: () => <Notes machine={machine} canChange={canChange} />,
    about: () => <About test={test} machine={machine} />,
  }[shown];
  const needsMachine = shown === "files" || shown === "app";
  return (
    <SideList
      title={t("details.label")}
      open={open}
      onClose={() => details.set({ open: false })}
    >
      <div className="flex h-full flex-col">
        <div className="flex shrink-0 overflow-x-auto p-2">
          <ViewTabs
            label={t("details.show")}
            tabs={tabs.map((id) => ({ id, label: t(`details.tabs.${id}`) }))}
            value={shown}
            onChange={(next) => details.set({ tab: next })}
          />
        </div>
        <Pane
          key={`${machine.id}:${shown}`}
          edge="top"
          className="flex-1 overflow-y-auto"
        >
          {needsMachine && !usable ? (
            <EmptyState title={t("files.notUsable")} />
          ) : (
            body()
          )}
        </Pane>
      </div>
    </SideList>
  );
}
