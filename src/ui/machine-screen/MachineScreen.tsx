import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useTranslation } from "react-i18next";
import { Button, IconButton } from "@/components/button";
import { DeviceFrame } from "@/components/device-frame";
import { DropHint } from "@/components/float-line";
import {
  AppsIcon,
  ArrowLeftIcon,
  ChevronDownIcon,
  DashIcon,
  HomeIcon,
  PlusIcon,
  SquareIcon,
  SyncIcon,
  UploadIcon,
} from "@/components/icons";
import { ActionRow, Pane } from "@/components/pane";
import { useDelayedBusy } from "@/components/use-delayed-busy";
import type { DeviceButton } from "@/types/screen-protocol";
import type { Machine } from "@/types/tests";
import { LEAVE_KEYS } from "./keyboard";
import { ScreenNote, ScreenStatus } from "./ScreenStatus";
import { ScreenStats } from "./ScreenStats";
import { ScreenTools } from "./ScreenTools";
import { SoftKeyboard } from "./SoftKeyboard";
import { Stage, toChoice } from "./stage";
import { useSession } from "./use-session";

/** Until the machine says its size, a phone looks like most phones. */
const PHONE = { width: 9, height: 20 };

const BUTTONS: { button: DeviceButton; icon: typeof HomeIcon }[] = [
  { button: "back", icon: ArrowLeftIcon },
  { button: "home", icon: HomeIcon },
  { button: "recents", icon: AppsIcon },
  { button: "volume_down", icon: DashIcon },
  { button: "volume_up", icon: PlusIcon },
  { button: "power", icon: SquareIcon },
  { button: "rotate", icon: SyncIcon },
];

export interface MachineScreenProps {
  /** Give it the machine's id as key too, so another one starts anew. */
  machine: Pick<Machine, "id"> & {
    system: Pick<Machine["system"], "form">;
    /** With it, the screen is there the moment the machine is. */
    state?: Machine["state"];
  };
  name: string;
  /** A second line while it connects, like the host. */
  detail?: string;
  /** The shared link it is watched with. */
  share?: string;
  /** Take control at the start when nobody else has it. */
  control?: boolean;
  /** Files that were dropped or pasted. */
  onFiles?: (files: File[]) => void;
  onClose?: () => void;
  /** More buttons at the end of the tool row. */
  actions?: ReactNode;
}

/** The screen of a machine with everything to use it. */
export function MachineScreen({
  machine,
  name,
  detail,
  share,
  control = true,
  onFiles,
  onClose,
  actions,
}: MachineScreenProps) {
  const { t } = useTranslation();
  const isPhone = machine.system.form !== "desktop";
  // A desktop shows its screen while it starts. A phone is only on by then.
  const isStarting =
    machine.state?.state === "queued" ||
    (isPhone && machine.state?.state === "starting");
  const { session, state } = useSession({
    machine: machine.id,
    share,
    control,
    starting: isStarting,
  });
  useEffect(() => {
    if (!isStarting) session.ready();
  }, [session, isStarting]);
  const rootRef = useRef<HTMLDivElement>(null);
  const surfaceRef = useRef<HTMLDivElement>(null);
  const toolsRef = useRef<HTMLDivElement>(null);
  const [stage, setStage] = useState<Stage | null>(null);
  const [dragging, setDragging] = useState(false);
  const [zoomed, setZoomed] = useState(false);
  const [typing, setTyping] = useState(false);
  const [size, setSize] = useState("fit");
  const [stats, setStats] = useState(false);
  const [toolsOpen, setToolsOpen] = useState(false);
  const { isFull, toggleFull, canFull } = useFullScreen(rootRef);

  const filesRef = useRef(onFiles);
  useLayoutEffect(() => {
    filesRef.current = onFiles;
  });

  useLayoutEffect(() => {
    const surface = surfaceRef.current;
    if (!surface) return;
    const made = new Stage(session, surface, isPhone, {
      onLeave: () => {
        setToolsOpen(true);
        // In full screen the row is only drawn now.
        requestAnimationFrame(() =>
          toolsRef.current
            ?.querySelector<HTMLElement>("button:not(:disabled)")
            ?.focus(),
        );
      },
      onFiles: (files) => filesRef.current?.(files),
      onDragging: (now) => setDragging(now && !!filesRef.current),
      onZoomed: setZoomed,
    });
    setStage(made);
    return () => made.close();
  }, [session, isPhone]);

  const isTyping = typing && state.control;
  const covered = useCovered(rootRef, isTyping);
  useEffect(() => stage?.freeze(isTyping), [stage, isTyping]);

  const focus = useCallback(() => {
    setToolsOpen(false);
    stage?.focus();
  }, [stage]);

  // Typing works at once, unless somebody is busy elsewhere on the page.
  const { activeElement } = document;
  const isFree = activeElement === null || activeElement === document.body;
  useEffect(() => {
    if (state.control && isFree) stage?.focus();
    // Only when control comes, not whenever a focus is lost.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stage, state.control]);

  // Never a picture that looks alive and is not.
  const isWaiting = useDelayedBusy(
    state.phase === "waiting" || state.phase === "connecting",
  );
  const isOld = isWaiting || ["silent", "lost", "closed"].includes(state.phase);

  const tools = (
    <ScreenTools
      machine={machine.id}
      session={session}
      state={state}
      isPhone={isPhone}
      isShared={share !== undefined}
      typing={isTyping}
      onTyping={(next) => {
        setTyping(next);
        if (!next) focus();
      }}
      size={size}
      onSize={(next) => {
        setSize(next);
        stage?.setSize(toChoice(next));
      }}
      zoomed={zoomed}
      onUnzoom={() => {
        stage?.unzoom();
        focus();
      }}
      stats={stats}
      onStats={setStats}
      isFull={isFull}
      onFull={
        canFull
          ? () => {
              toggleFull();
              focus();
            }
          : undefined
      }
      onDone={focus}
      actions={actions}
    />
  );

  const surface = (
    <div
      ref={surfaceRef}
      role="application"
      tabIndex={0}
      aria-label={t("screen.label", { name, keys: LEAVE_KEYS.join("+") })}
      data-takes-keys=""
      data-phase={state.phase}
      data-control={state.control}
      className="relative isolate min-w-0 flex-1 touch-none select-none overflow-hidden outline-none"
      style={{ opacity: isOld ? 0.4 : 1 }}
    />
  );

  return (
    <Pane
      ref={rootRef as React.Ref<HTMLElement>}
      data-slot="machine-screen"
      className="relative flex flex-1 flex-col"
      style={{ paddingBottom: covered }}
    >
      {!isFull && (
        <ActionRow ref={toolsRef} aria-label={t("screen.tools")}>
          {tools}
        </ActionRow>
      )}
      <Pane
        edge={isFull ? "none" : "top"}
        className="relative flex flex-1 overflow-hidden"
      >
        {isPhone ? (
          <DeviceFrame
            {...(state.size ?? PHONE)}
            buttons={BUTTONS.map(({ button, icon: Icon }) => (
              <IconButton
                key={button}
                label={t(`screen.button.${button}`)}
                disabled={!state.control}
                onClick={() => stage?.button(button)}
              >
                <Icon />
              </IconButton>
            ))}
          >
            {surface}
          </DeviceFrame>
        ) : (
          surface
        )}
        {stats && <ScreenStats session={session} />}
        {isFull && (
          <div className="pointer-events-none absolute inset-x-0 top-0 z-30 flex justify-center">
            {toolsOpen ? (
              <ActionRow
                floating
                ref={toolsRef}
                aria-label={t("screen.tools")}
                className="pointer-events-auto"
              >
                {tools}
              </ActionRow>
            ) : (
              <Button
                aria-label={t("screen.showTools")}
                className="pointer-events-auto"
                onClick={() => setToolsOpen(true)}
              >
                <ChevronDownIcon />
              </Button>
            )}
          </div>
        )}
        <ScreenNote session={session} state={state} onControl={focus} />
        <ScreenStatus
          session={session}
          state={state}
          name={name}
          detail={detail}
          onClose={onClose}
        />
        {dragging && (
          <DropHint>
            <UploadIcon />
            {t("screen.drop")}
          </DropHint>
        )}
      </Pane>
      {isTyping && <SoftKeyboard keyboard={session.keyboard} />}
    </Pane>
  );
}

/** With Keyboard Lock even Esc, Alt+Tab and the Windows key arrive. */
type LockableKeyboard = { lock?: () => Promise<void>; unlock?: () => void };
const systemKeys = () =>
  (navigator as Navigator & { keyboard?: LockableKeyboard }).keyboard;

function useFullScreen(ref: React.RefObject<HTMLElement | null>) {
  const [isFull, setIsFull] = useState(false);
  useEffect(() => {
    const update = () => {
      const now = !!ref.current && document.fullscreenElement === ref.current;
      setIsFull(now);
      if (now)
        systemKeys()
          ?.lock?.()
          .catch(() => {});
      else systemKeys()?.unlock?.();
    };
    document.addEventListener("fullscreenchange", update);
    return () => document.removeEventListener("fullscreenchange", update);
  }, [ref]);
  const toggleFull = () => {
    if (document.fullscreenElement) void document.exitFullscreen();
    else void ref.current?.requestFullscreen().catch(() => {});
  };
  return { isFull, toggleFull, canFull: document.fullscreenEnabled };
}

/** How much of the bottom an on screen keyboard covers, in page pixels. */
function useCovered(
  ref: React.RefObject<HTMLElement | null>,
  isTyping: boolean,
): number {
  const [covered, setCovered] = useState(0);
  useEffect(() => {
    const view = window.visualViewport;
    if (!isTyping || !view) return;
    const update = () => {
      const bottom = ref.current?.getBoundingClientRect().bottom ?? 0;
      setCovered(Math.max(0, bottom - view.offsetTop - view.height));
    };
    update();
    view.addEventListener("resize", update);
    view.addEventListener("scroll", update);
    return () => {
      view.removeEventListener("resize", update);
      view.removeEventListener("scroll", update);
      setCovered(0);
    };
  }, [ref, isTyping]);
  return covered;
}
