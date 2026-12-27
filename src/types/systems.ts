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

/** A part of the log of a build. Ask again from "next" for more. */
export const SystemLog = z.object({
  /** 0 instead of what was asked when a new build started a new log. */
  from: Count,
  /** The same as "from" when there is nothing new. */
  next: Count,
  text: z.string().max(1_000_000),
});

export const SystemState = z.enum(["not_built", "building", "ready", "failed"]);

/** Where a system can be made from. "publisher" is the normal way. */
export const SourceKind = z.enum(["publisher", "evaluation", "file"]);

/** A license key of Windows. */
export const ProductKey = z.string().regex(/^[A-Z0-9]{5}(-[A-Z0-9]{5}){4}$/);

/** What a system was made from. */
export const MadeFrom = z.object({
  kind: SourceKind,
  name: z.string().max(500),
  /** Like "Windows 11 Pro". */
  edition: z.string().max(100).optional(),
  /** Why the normal way did not work. */
  why: Message.optional(),
});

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
  /** Where it comes from and what its license says, in a sentence. */
  note: z.string().max(1000).optional(),
  /**
   * Who is signed in on its machines, for when an app asks for the password. It
   * is the same everywhere and no secret.
   */
  account: z
    .object({ user: z.string().max(64), password: z.string().max(64) })
    .optional(),
  build: BuildProgress.optional(),
  error: ErrorBody.optional(),
  builtAt: Time.optional(),
  supportEndsAt: Time.optional(),
  /** When an evaluation stops working. It is built again before that. */
  expiresAt: Time.optional(),
  source: MadeFrom.optional(),
  diskMb: Count.optional(),
});
export type System = z.infer<typeof System>;
