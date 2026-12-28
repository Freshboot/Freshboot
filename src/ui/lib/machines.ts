import type { TFunction } from "i18next";
import type { StatusTone } from "@/components/status";
import type { Machine, Test } from "@/types/tests";

/** What says how a machine is doing. */
export type MachineLook = Pick<
  Machine,
  "state" | "lost" | "progress" | "failure" | "closeAsked"
>;

const TONES: Record<Machine["state"]["state"], StatusTone> = {
  queued: "idle",
  starting: "info",
  ready: "ok",
  copying: "info",
  installing: "info",
  opening: "info",
  opened: "ok",
  no_window: "warn",
  unverified: "warn",
  failed: "bad",
  closing: "warn",
  closed: "idle",
};

/** A lost host means nobody knows what the machine does right now. */
export const machineTone = ({ state, lost }: MachineLook): StatusTone =>
  lost ? "warn" : TONES[state.state];

export const testTones: Record<Test["state"], StatusTone> = {
  queued: "idle",
  opening: "info",
  running: "ok",
  problem: "bad",
  finished: "idle",
};

/** Just made, and the queue did not look yet, so there is no reason to wait. */
const isNew = (state: Machine["state"]) =>
  state.state === "queued" &&
  state.reason === "opening" &&
  state.message === "";

export const machineText = (
  t: TFunction,
  { state, lost }: MachineLook,
): string => {
  if (lost) return t("machine.hostLost");
  if (state.state === "failed") return t(`machine.failed.${state.step}`);
  if (state.state === "queued") {
    return isNew(state)
      ? t("machine.state.starting")
      : t("machine.queued", { place: state.place });
  }
  return t(`machine.state.${state.state}`);
};

const QUEUE_REASONS = [
  "opening",
  "no_room",
  "no_memory",
  "no_disk",
  "preparing",
  "person_limit",
  "total_limit",
  "no_host",
] as const;

/** Why it is in this state, when there is more to say than the state. */
export function machineReason(
  t: TFunction,
  { state, lost, progress, failure }: MachineLook,
): string | null {
  if (lost) return t("machine.hostLostHint");
  switch (state.state) {
    case "queued": {
      if (isNew(state)) return null;
      const known = QUEUE_REASONS.find((reason) => reason === state.reason);
      return known ? t(`machine.waits.${known}`) : state.message || null;
    }
    case "ready":
    case "failed":
    case "unverified":
      return state.message || null;
    case "no_window":
      return state.message || t("machine.noWindowHint");
    case "closing":
      return t(`machine.closes.${state.reason}`);
    case "closed":
      return failure?.message || null;
    case "copying":
    case "installing":
      return progress?.message ?? null;
    default:
      return null;
  }
}

const BUSY: Machine["state"]["state"][] = [
  "queued",
  "starting",
  "copying",
  "installing",
  "opening",
  "closing",
];

/** Something goes on, so how long it already takes is worth showing. */
export const isBusy = ({ state, lost }: MachineLook) =>
  !lost && BUSY.includes(state.state);

/** It is there to be looked at. */
export const hasScreen = ({ state }: MachineLook) =>
  state.state !== "queued" &&
  state.state !== "closed" &&
  !(state.state === "failed" && !state.usable);

/** The screen comes later. A computer shows it while it starts, a phone is only
 * on when it is ready. */
export const isDark = ({
  state,
  system,
}: {
  state?: Machine["state"];
  system: Pick<Machine["system"], "form">;
}) =>
  state?.state === "queued" ||
  (state?.state === "starting" && system.form !== "desktop");

/** It runs and does what it is told. */
export const isUsable = (machine: MachineLook) =>
  hasScreen(machine) &&
  !machine.lost &&
  !machine.closeAsked &&
  !["starting", "closing"].includes(machine.state.state);

export const isOpen = (machine: MachineLook) =>
  machine.state.state !== "closed";
