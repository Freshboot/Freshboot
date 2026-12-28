import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import { Button, IconButton } from "@/components/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/dropdown-menu";
import { EmptyState } from "@/components/empty-state";
import {
  BroadcastIcon,
  BeakerIcon,
  ChevronDownIcon,
  DeviceCameraIcon,
  ListUnorderedIcon,
  UndoIcon,
} from "@/components/icons";
import { FullLayout } from "@/components/layouts/layouts";
import { Pane } from "@/components/pane";
import { RowMenuButton } from "@/components/row-actions";
import { StatusDot } from "@/components/status";
import { SystemIcon } from "@/components/system-icon";
import { useCan } from "@/data/session";
import { useIsMobile } from "@/hooks/use-mobile";
import {
  hasScreen,
  isOpen,
  machineReason,
  machineText,
  machineTone,
} from "@/lib/machines";
import { navigate } from "@/lib/router";
import { useManyHosts } from "@/lib/systems";
import { MachineScreen } from "@/machine-screen/MachineScreen";
import { Page } from "@/shell/Page";
import { ShareButton } from "@/share/ShareButton";
import { ClosedMachine } from "@/results/ClosedMachine";
import { MarkButton } from "@/results/Mark";
import { NetworkMark } from "@/network/NetworkMark";
import { NetworkMenu } from "@/network/NetworkMenu";
import type { Machine, Test } from "@/types/tests";
import { details, showDetails } from "./details";
import { MachineDetails } from "./MachineDetails";
import { ClosingSoon, MachineStateLine } from "./MachineState";
import { machineNames } from "./names";
import { useSendFiles } from "./SendFiles";
import { useMachineActions } from "./use-machine-actions";

/** Goes through the open machines with Ctrl+Shift and an arrow key. */
function useSwitchKeys(machines: Machine[], current: string) {
  const ids = machines
    .filter((machine) => isOpen(machine) || machine.id === current)
    .map(({ id }) => id)
    .join(" ");
  const test = machines[0]?.test;
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (!event.ctrlKey || !event.shiftKey || event.altKey || event.metaKey) {
        return;
      }
      const step = { ArrowUp: -1, ArrowLeft: -1, ArrowDown: 1, ArrowRight: 1 }[
        event.key
      ];
      if (!step) return;
      // Left and right select words, which whoever types keeps.
      const { target } = event;
      const typing =
        target instanceof Element &&
        target.closest("[data-takes-keys], input, textarea");
      if (typing && /Left|Right/.test(event.key)) return;
      const all = ids.split(" ");
      if (all.length < 2) return;
      event.preventDefault();
      event.stopPropagation();
      const next = all.at((all.indexOf(current) + step) % all.length);
      navigate(`/tests/${test}/${next}`);
    };
    // Before the screen, which takes every key while it has the focus.
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [ids, current, test]);
}

function Switcher({ test, machine }: { test: Test; machine: Machine }) {
  const { t } = useTranslation();
  const names = machineNames(test.machines);
  if (test.machines.length < 2) return null;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <IconButton
          label={t("machine.switch")}
          aria-keyshortcuts="Control+Shift+ArrowUp Control+Shift+ArrowDown"
        >
          <ChevronDownIcon />
        </IconButton>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        {test.machines.map((one, at) => (
          <DropdownMenuItem
            key={one.id}
            aria-current={one.id === machine.id || undefined}
            onSelect={() => navigate(`/tests/${test.id}/${one.id}`)}
          >
            <StatusDot tone={machineTone(one)} />
            {t("machine.switchTo", {
              name: names[at],
              state: machineText(t, one),
            })}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** In place of the screen when there is none: why, and what can be done. */
function NoScreen({
  test,
  machine,
  onClose,
}: {
  test: Test;
  machine: Machine;
  onClose?: () => void;
}) {
  const { t } = useTranslation();
  const why = machineReason(t, machine) ?? undefined;
  return (
    <div className="flex min-h-0 flex-1 flex-col items-center justify-center overflow-y-auto">
      <EmptyState
        title={machineText(t, machine)}
        hint={why}
        action={
          <div className="flex flex-wrap justify-center gap-2">
            {onClose && <Button onClick={onClose}>{t("machine.close")}</Button>}
            {!onClose && (
              <Button onClick={() => showDetails("activity")}>
                {t("machine.seeLog")}
              </Button>
            )}
            <Button onClick={() => navigate(`/tests/${test.id}`)}>
              {t("machine.backToTest")}
            </Button>
          </div>
        }
      />
    </div>
  );
}

/** One machine in the whole tab: its screen, its tools and what happened. */
export function MachineView({
  test,
  machine,
  canChange,
}: {
  test: Test;
  machine: Machine;
  canChange: boolean;
}) {
  const { t } = useTranslation();
  const isMobile = useIsMobile();
  const files = useSendFiles();
  const actions = useMachineActions(machine, {
    canChange,
    onFiles: files.send,
  });
  const member = useCan("member");
  const manyHosts = useManyHosts();
  const detailsOpen = details.use((state) => state.open);
  useSwitchKeys(test.machines, machine.id);

  const { doing, usable, over } = actions;
  const { state } = machine;
  const name =
    machineNames(test.machines)[test.machines.indexOf(machine)] ??
    machine.system.name;
  const screen = hasScreen(machine);
  const reason = machineReason(t, machine);
  const toWall = () => navigate(`/tests/${test.id}`);
  const send = (picked: File[]) => files.send(machine, picked);
  const wentWrong = ["failed", "no_window", "unverified"].includes(state.state);
  const needsWords =
    machine.lost || wentWrong || (state.state === "ready" && !!state.message);
  const band = screen && (needsWords || machine.closingSoon || isMobile);
  const networkMenu = canChange && !over && screen && (
    <NetworkMenu
      path={`/machines/${machine.id}`}
      network={machine.network}
      title={t("network.menu")}
    >
      <IconButton label={t("network.menu")}>
        <BroadcastIcon />
      </IconButton>
    </NetworkMenu>
  );

  return (
    <Page
      docs="wall"
      crumbs={[
        {
          label: test.name,
          path: `/tests/${test.id}`,
          icon: <BeakerIcon />,
        },
        { label: name, icon: <SystemIcon system={machine.system} /> },
      ]}
      tools={
        <>
          {!band && screen && <MachineStateLine machine={machine} />}
          {!band && screen && <NetworkMark machine={machine} />}
          <MarkButton
            path={`/machines/${machine.id}/mark`}
            mark={machine.mark}
            name={name}
            canChange={canChange}
            compact={isMobile}
          />
          {member && (
            <ShareButton test={test} machine={machine} canChange={canChange} />
          )}
          {/* A phone has no room up here, it is in the line below. */}
          {!isMobile && networkMenu}
          <Switcher test={test} machine={machine} />
          <IconButton
            label={t("machine.details")}
            aria-pressed={detailsOpen}
            onClick={() => details.set({ open: !detailsOpen })}
          >
            <ListUnorderedIcon />
          </IconButton>
        </>
      }
    >
      {files.dialog}
      <FullLayout
        side={
          <MachineDetails
            test={test}
            machine={machine}
            usable={usable}
            canChange={canChange}
            onFiles={send}
          />
        }
      >
        {band && (
          <div
            data-slot="machine-band"
            className="flex min-h-action-row shrink-0 flex-col justify-center gap-1 px-3 py-1"
          >
            {(needsWords || isMobile) && (
              <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
                <MachineStateLine machine={machine} />
                <NetworkMark machine={machine} />
                {reason && (
                  <span
                    className="line-clamp-2 min-w-0 flex-1 break-words text-fg-dim"
                    title={reason}
                  >
                    {reason}
                  </span>
                )}
                {wentWrong && !machine.lost && (
                  <Button
                    onClick={() => showDetails(usable ? "logs" : "activity")}
                  >
                    {t("machine.seeLog")}
                  </Button>
                )}
                {isMobile && <span className="ms-auto">{networkMenu}</span>}
              </div>
            )}
            <ClosingSoon
              machine={machine}
              busy={doing === "extend"}
              onExtend={usable ? () => void actions.extend() : undefined}
            />
          </div>
        )}
        <Pane
          edge={band ? "top" : "none"}
          className="relative flex min-h-0 flex-1 flex-col"
        >
          {state.state === "closed" ? (
            <ClosedMachine
              key={machine.id}
              test={test}
              machine={machine}
              canChange={canChange}
            />
          ) : screen ? (
            <MachineScreen
              key={machine.id}
              machine={machine}
              name={name}
              detail={manyHosts ? machine.host?.name : undefined}
              control={canChange}
              onFiles={usable ? send : undefined}
              onClose={toWall}
              actions={
                canChange &&
                !over && (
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
                    <RowMenuButton
                      actions={actions.menu.filter(({ id }) => id !== "open")}
                    />
                  </>
                )
              }
            />
          ) : (
            <NoScreen
              test={test}
              machine={machine}
              onClose={
                canChange && !over ? () => void actions.close() : undefined
              }
            />
          )}
        </Pane>
      </FullLayout>
    </Page>
  );
}
