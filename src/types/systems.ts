import { z } from "zod";
import { Count, ErrorBody, Id, Message, Time } from "./common.ts";

export const SystemId = z.string().regex(/^[a-z0-9][a-z0-9.-]{0,63}$/);

export const SystemFamily = z.enum(["windows", "linux", "android"]);

export const MachineSize = z.object({
  cpus: z.int().min(1).max(256),
  memoryMb: z.int().min(128),
});
export type MachineSize = z.infer<typeof MachineSize>;

export const BuildProgress = z.object({
  /** What is being done, like "download". */
  step: z.string().max(64),
  /** Counts from 1. */
  number: z.int().min(1),
  steps: z.int().min(1),
  /** Missing when nobody knows how far along it is. */
  percent: z.number().min(0).max(100).optional(),
  message: Message,
  startedAt: Time,
});

export const SystemState = z.enum(["not_built", "building", "ready", "failed"]);

/** One system as one host has it. */
export const System = z.object({
  id: SystemId,
  name: z.string().max(100),
  family: SystemFamily,
  version: z.string().max(50),
  form: z.enum(["desktop", "phone", "tablet"]),
  /**
   * "ready" means a test copy was opened and checked. A system that is built
   * again in the background stays "ready" and has a build.
   */
  state: SystemState,
  /** The first one is the default. */
  sizes: z.array(MachineSize).min(1).max(10),
  /** What a person has to accept before a build, like "android_sdk". */
  licenses: z.array(Id).max(10),
  build: BuildProgress.optional(),
  error: ErrorBody.optional(),
  builtAt: Time.optional(),
  supportEndsAt: Time.optional(),
  diskMb: Count.optional(),
});
export type System = z.infer<typeof System>;
