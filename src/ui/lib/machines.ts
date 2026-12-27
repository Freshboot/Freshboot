import type { TFunction } from "i18next";
import type { StatusTone } from "@/components/status";
import type { Machine, Test } from "@/types/tests";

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
export const machineTone = ({ state, lost }: Machine): StatusTone =>
  lost ? "warn" : TONES[state.state];

export const testTones: Record<Test["state"], StatusTone> = {
  queued: "idle",
  opening: "info",
  running: "ok",
  problem: "bad",
  finished: "idle",
};

export const machineText = (t: TFunction, { state, lost }: Machine): string =>
  lost ? t("machine.hostLost") : t(`machine.state.${state.state}`);

export const isOpen = (machine: Machine) => machine.state.state !== "closed";
