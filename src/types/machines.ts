import { z } from "zod";
import { Code, Count, Details, Id, Message, Time } from "./common.ts";

/**
 * The states of a machine and which one may follow which. ARCHITECTURE.md has
 * the rule for each. protocol/states.json holds the same table for the Go side.
 */
export const machineTransitions = {
  queued: ["queued", "starting", "failed", "closing"],
  starting: ["ready", "failed", "closing"],
  ready: ["copying", "installing", "opening", "failed", "closing"],
  copying: ["ready", "installing", "opening", "failed", "closing"],
  installing: ["ready", "opening", "failed", "closing"],
  opening: ["opened", "no_window", "unverified", "failed", "closing"],
  opened: [
    "ready",
    "copying",
    "installing",
    "opening",
    "no_window",
    "failed",
    "closing",
  ],
  no_window: [
    "ready",
    "copying",
    "installing",
    "opening",
    "opened",
    "failed",
    "closing",
  ],
  unverified: [
    "ready",
    "copying",
    "installing",
    "opening",
    "opened",
    "failed",
    "closing",
  ],
  failed: ["copying", "installing", "opening", "closing"],
  closing: ["closed"],
  closed: [],
} as const satisfies Record<string, readonly string[]>;

export type MachineStateName = keyof typeof machineTransitions;

/** Whether a machine may go from one state to the next within one run. */
export function mayFollow(
  from: MachineStateName,
  to: MachineStateName,
): boolean {
  return (machineTransitions[from] as readonly string[]).includes(to);
}

/** How long something took, with the parts it was made of. */
export const Timing = z.object({
  totalMs: Count,
  parts: z.record(z.string().max(64), Count),
});

const base = {
  machine: Id,
  /** Starts at 1 and goes up on every wipe, so late news of an old copy shows. */
  run: z.int().min(1),
  at: Time,
};

/** Why a machine closed. */
export const CloseReason = z.enum([
  "asked",
  "idle",
  "lifetime",
  /** It crashed or never started. A "failed" before this says why. */
  "broken",
  /** The system in the machine shut itself down. */
  "turned_off",
  "host_stopped",
  /** The host had no connection to the server for too long. */
  "server_lost",
]);

/** The steps a machine can fail at. "running" is a crash later on. */
const FailureStep = z.enum([
  "starting",
  "copying",
  "installing",
  "opening",
  "running",
]);

/**
 * A change of state with what proves it. The proof is part of the shape:
 * "opened" without a window does not parse.
 */
export const MachineState = z.discriminatedUnion("state", [
  z.object({
    ...base,
    state: z.literal("queued"),
    /** Counts from 1. A new place or reason is another "queued". */
    place: z.int().min(1),
    reason: Code,
    message: Message,
  }),
  z.object({ ...base, state: z.literal("starting") }),
  z.object({
    ...base,
    state: z.literal("ready"),
    /** Only on the first ready of a run: how long opening took. */
    timing: Timing.optional(),
    /** After an install, when there is something to know about it. */
    message: Message.optional(),
  }),
  z.object({ ...base, state: z.literal("copying") }),
  z.object({ ...base, state: z.literal("installing") }),
  z.object({ ...base, state: z.literal("opening") }),
  z.object({
    ...base,
    state: z.literal("opened"),
    window: z.object({
      title: z.string().max(500),
      program: z.string().max(500).optional(),
    }),
  }),
  z.object({
    ...base,
    state: z.literal("no_window"),
    message: Message,
    details: Details.optional(),
  }),
  z.object({
    ...base,
    state: z.literal("unverified"),
    message: Message,
    details: Details.optional(),
  }),
  z.object({
    ...base,
    state: z.literal("failed"),
    step: FailureStep,
    code: Code,
    message: Message,
    details: Details.optional(),
    /** False when the machine itself is gone, true when it still runs. */
    usable: z.boolean(),
  }),
  z.object({
    ...base,
    state: z.literal("closing"),
    reason: CloseReason,
  }),
  z.object({ ...base, state: z.literal("closed") }),
]);
export type MachineState = z.infer<typeof MachineState>;
