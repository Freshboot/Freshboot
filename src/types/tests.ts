/** Shapes of tests, their machines and what is done with them. */
import { z } from "zod";
import { Count, Details, ErrorBody, Id, Message, Time } from "./common.ts";
import {
  hostEvents,
  hostMethods,
  InstallMode,
  Moment,
} from "./host-protocol.ts";
import { MachineState } from "./machines.ts";
import { NetworkAllow, NetworkConditions } from "./network.ts";
import { MachineSize, System, SystemId } from "./systems.ts";

/** An account as others see it. Null where the account is gone. */
export const Person = z.object({ id: Id, name: z.string() });
export type Person = z.infer<typeof Person>;

const Name = z.string().trim().min(1).max(100);

/** What a machine of a test may reach, and how good its connection is. */
const Network = z.object({
  mode: z.enum(["internet", "off"]),
  conditions: NetworkConditions,
});

/** One system of a test. */
export const TestSystem = z.object({
  system: SystemId,
  /** Missing means the default of the system. */
  size: MachineSize.optional(),
  /** Which file of the build goes on it. Missing means the one that fits. */
  file: Id.optional(),
});
export type TestSystem = z.infer<typeof TestSystem>;

/** The most machines one test can have, also over time. */
export const MAX_MACHINES = 100;

const Lifetime = z.int().min(60).max(31_536_000);

export const TestSetup = z.object({
  build: Id.optional(),
  /** Missing means as the app is set for each system. */
  install: InstallMode.optional(),
  systems: z.array(TestSystem).min(1).max(MAX_MACHINES),
  network: Network,
  /**
   * Records the screen of every machine from the start, unless an admin turned
   * recording off.
   */
  record: z.boolean(),
  /** How long a machine may stay open. */
  lifetimeSeconds: Lifetime,
  /**
   * Closes a machine nobody uses for this long, set for tests opened with an
   * API key. The limit of the server counts too.
   */
  idleSeconds: z.int().min(60).optional(),
  /** Like America/Chicago. */
  timeZone: z.string().max(64),
  /** Like en-US. */
  locale: z.string().max(35),
  /** Missing means the host with the fewest machines. */
  host: Id.optional(),
});
export type TestSetup = z.infer<typeof TestSetup>;

export const NewTest = z.object({
  name: Name,
  build: TestSetup.shape.build,
  /**
   * What to do with the file of the build. The app remembers it for these
   * systems. Missing means as it is set there.
   */
  install: TestSetup.shape.install,
  systems: TestSetup.shape.systems,
  /** What is missing comes from the settings of the server. */
  network: Network.partial().optional(),
  /** Missing means yes, when the server records. */
  record: z.boolean().optional(),
  /** Missing means the longest time the server allows. */
  lifetimeSeconds: Lifetime.optional(),
  /** Only you and admins can see it. */
  private: z.boolean().default(false),
  timeZone: z
    .string()
    .max(64)
    .regex(/^[A-Za-z0-9_+/-]+$/)
    .default("UTC"),
  locale: z
    .string()
    .regex(/^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/)
    .max(35)
    .default("en-US"),
  /** The host to open the machines on. Missing picks one with room. */
  host: Id.optional(),
});
export type NewTest = z.output<typeof NewTest>;

export const TestChange = z.strictObject({
  name: Name.optional(),
  private: z.boolean().optional(),
  /** A pinned test is never removed to save space. */
  pinned: z.boolean().optional(),
});
export type TestChange = z.infer<typeof TestChange>;

/**
 * What a person said about a test or a machine of it. Freshboot never sets one
 * itself.
 */
export const Verdict = z.enum(["works", "problem", "unchecked"]);
export type Verdict = z.infer<typeof Verdict>;

export const Mark = z.object({
  verdict: Verdict,
  comment: z.string(),
  /** Null when the account is gone. */
  by: Person.nullable(),
  at: Time,
});
export type Mark = z.infer<typeof Mark>;

export const NewMark = z.strictObject({
  verdict: Verdict,
  comment: z.string().trim().max(2000).default(""),
});
export type NewMark = z.output<typeof NewMark>;

export const NewNote = z.strictObject({
  text: z.string().trim().min(1).max(2000),
});

/** The app a machine was opened with, as it was then. */
export const TestedApp = z.object({
  id: Id,
  name: z.string(),
  version: z.string().nullable(),
  /** The number of the build. */
  build: z.int(),
  /** The file that went on the machine, null for a web build. */
  file: z.string().nullable(),
  sha256: z.string().nullable(),
  size: Count.nullable(),
  url: z.string().nullable(),
});
export type TestedApp = z.infer<typeof TestedApp>;

/** How a machine ended or what went wrong with it last. */
const Failure = z.object({
  step: z.string(),
  code: z.string(),
  message: Message,
  /** The lines of the log that say the most about it. */
  details: Details.optional(),
});

/** One machine of a test, also after it was closed. */
export const Machine = z.object({
  id: Id,
  test: Id,
  system: System.pick({
    id: true,
    name: true,
    family: true,
    version: true,
    form: true,
  }),
  size: MachineSize,
  /** Null while it waits, and when the host was removed. */
  host: z.object({ id: Id, name: z.string() }).nullable(),
  state: MachineState,
  /**
   * The host is not connected, so `state` is only what was last known. The
   * machine may still run there.
   */
  lost: z.boolean(),
  /** Somebody asked to close it. A lost host does that when it is back. */
  closeAsked: z.boolean(),
  /** What went wrong last. It stays after the machine is closed. */
  failure: Failure.nullable(),
  progress: hostEvents["machine.progress"]
    .omit({ machine: true, run: true })
    .nullable(),
  network: Network,
  /** The private addresses it was allowed to reach. */
  privateAccess: z.array(NetworkAllow),
  createdAt: Time,
  /** When its time is up. Null before it is ready. */
  closesAt: Time.nullable(),
  /** It will be closed soon if nobody does anything. */
  closingSoon: z
    .object({ reason: z.enum(["idle", "lifetime"]), at: Time })
    .nullable(),
  /** Null while it is open. */
  endedAt: Time.nullable(),
  /** Who controls it in a browser right now. */
  control: z.object({ name: z.string() }).nullable(),
  /** Browsers that show its screen right now. */
  viewers: Count,
  /** Its screen is being recorded right now. */
  recording: z.boolean(),
  /** Null until a person said something. */
  mark: Mark.nullable(),
  app: TestedApp.nullable(),
  /** Null while it waits, and when nothing is known. */
  hostName: z.string().nullable(),
  /** When the system on that host was built. */
  systemBuiltAt: Time.nullable(),
});
export type Machine = z.infer<typeof Machine>;

/**
 * The state of a test comes from its machines:
 *
 * - finished: all are closed
 * - problem: one that is open failed, or its host is lost
 * - queued: all that are open wait for room
 * - opening: none is ready yet
 * - running: everything else
 */
export const TestState = z.enum([
  "queued",
  "opening",
  "running",
  "problem",
  "finished",
]);
export type TestState = z.infer<typeof TestState>;

export const Test = z.object({
  id: Id,
  name: z.string(),
  /** Null when the account is gone. */
  owner: Person.nullable(),
  private: z.boolean(),
  state: TestState,
  setup: TestSetup,
  createdAt: Time,
  /** When the last machine was closed. */
  endedAt: Time.nullable(),
  /** Stays when the account is deleted. */
  ownerName: z.string().nullable(),
  pinned: z.boolean(),
  /** When it is removed. Null while it runs and when it is pinned. */
  keptUntil: Time.nullable(),
  mark: Mark.nullable(),
  machines: z.array(Machine),
});
export type Test = z.infer<typeof Test>;

/**
 * How a machine of a test did with what it was opened for:
 *
 * - working: not known yet
 * - opened: the app or the web address was seen open
 * - ready: there was nothing to open by itself, the machine is ready
 * - closed: someone closed it before it was done
 * - timed_out: it took too long, or its time was up before it was done
 * - problem: the server, the host or the machine itself let it down
 * - not_opened: it was started, but no window was seen
 * - install_failed: the file could not be installed
 * - crashed: the app stopped on its own
 */
export const Outcome = z.enum([
  "working",
  "opened",
  "ready",
  "closed",
  "timed_out",
  "problem",
  "not_opened",
  "install_failed",
  "crashed",
]);
export type Outcome = z.infer<typeof Outcome>;

/** What waiting for a test gives. */
export const TestWait = z.object({
  /** What was waited for is there. False when the time was over first. */
  done: z.boolean(),
  /** The worst of the machines, or "working" while nothing went wrong. */
  outcome: Outcome,
  machines: z.array(
    z.object({
      id: Id,
      outcome: Outcome,
      /** Why, when there is something to say. */
      message: Message.nullable(),
    }),
  ),
  test: Test,
});
export type TestWait = z.infer<typeof TestWait>;

/**
 * How something that takes a while went:
 *
 * - done: it worked, or for a launch: we looked, and the result says what was
 *   seen
 * - failed: it did not, and `error` says why
 * - timed_out: it took too long and was given up
 * - not_supported: this system or host can't do it
 * - cancelled: the machine was wiped or closed in the middle
 * - unknown: the host was gone for too long, so nobody knows
 */
export const OperationState = z.enum([
  "running",
  "done",
  "failed",
  "timed_out",
  "not_supported",
  "cancelled",
  "unknown",
]);
export type OperationState = z.infer<typeof OperationState>;

/** A file that is kept, like a screenshot. Get it from /artifacts/<id>. */
export const KeptFile = z.object({
  id: Id,
  machine: Id,
  run: z.int(),
  kind: z.enum(["screenshot", "recording", "log", "changes"]),
  name: z.string(),
  type: z.string(),
  size: Count,
  /** Empty while it is not all here. */
  sha256: z.string(),
  at: Time,
  /**
   * - recording: the machine is being recorded, this is what has arrived
   * - arriving: the machine is done with it, the rest is still to come
   * - complete: all of it is here and checked
   * - incomplete: it lacks its end, after a crash, a limit or a problem
   */
  state: z.enum(["recording", "arriving", "complete", "incomplete"]),
  /** Why it was made, null when a person asked for it. */
  moment: Moment.nullable(),
  /** The screenshot this is an edited copy of. */
  copyOf: Id.nullable(),
  /** Who made the copy. */
  by: Person.nullable(),
});
export type KeptFile = z.infer<typeof KeptFile>;

/** What each kind of operation gives when it is done. */
export const operationResults = {
  install: hostMethods["machine.install"].result,
  launch: hostMethods["machine.launch"].result,
  uninstall: hostMethods["machine.uninstall"].result,
  command: hostMethods["machine.exec"].result,
  put_file: hostMethods["machine.put_file"].result,
  screenshot: KeptFile,
  logs: KeptFile,
  changes: KeptFile,
} as const;
export type OperationKind = keyof typeof operationResults;
export type OperationResult<K extends OperationKind> = z.infer<
  (typeof operationResults)[K]
>;

const operation = {
  id: Id,
  machine: Id,
  run: z.int().min(1),
  /** What it is about, like the name of the file or the command. */
  subject: z.string(),
  state: OperationState,
  startedAt: Time,
  endedAt: Time.nullable(),
  by: Person.nullable(),
  /** Only when it did not work. */
  error: ErrorBody.nullable(),
};
const operationOf = <K extends OperationKind>(kind: K) =>
  z.object({
    ...operation,
    kind: z.literal(kind),
    /** Only when it is done. */
    result: operationResults[kind].nullable() as z.ZodNullable<
      (typeof operationResults)[K]
    >,
  });
export const Operation = z.discriminatedUnion("kind", [
  operationOf("install"),
  operationOf("launch"),
  operationOf("uninstall"),
  operationOf("command"),
  operationOf("put_file"),
  operationOf("screenshot"),
  operationOf("logs"),
  operationOf("changes"),
]);
export type Operation = z.infer<typeof Operation>;

/** An operation without its result, which can be large. */
export const OperationNews = z.object({
  ...operation,
  kind: z.enum(
    Object.keys(operationResults) as [OperationKind, ...OperationKind[]],
  ),
});
export type OperationNews = z.infer<typeof OperationNews>;

/** One thing that happened to a machine. A test keeps them all. */
export const TimelineEntry = z.object({
  id: z.int(),
  test: Id,
  machine: Id,
  run: z.int().min(1),
  /**
   * - state: it got a new state, see `state`
   * - operation: somebody did something with it, see `operation`
   * - wipe, close, extend, network: somebody asked for that
   * - lost: its host was gone from `at` to `endedAt`
   * - missing: its host came back without it
   * - note: a person wrote `message`
   * - agent: an AI agent looked at it or used it, `message` says how
   */
  what: z.enum([
    "state",
    "operation",
    "wipe",
    "close",
    "extend",
    "network",
    "lost",
    "missing",
    "note",
    "agent",
  ]),
  at: Time,
  /** When it was over, like the end of an install. Null while it lasts. */
  endedAt: Time.nullable(),
  message: Message.nullable(),
  by: Person.nullable(),
  /** The name of the API key when an AI agent did it for `by`. */
  agent: z.string().nullable(),
  state: MachineState.nullable(),
  operation: OperationNews.nullable(),
});
export type TimelineEntry = z.infer<typeof TimelineEntry>;

/** One system with every host that knows it. */
export const SystemOffer = System.pick({
  id: true,
  name: true,
  family: true,
  version: true,
  form: true,
  sizes: true,
  licenses: true,
  note: true,
  account: true,
  supportEndsAt: true,
  buildMb: true,
  resultMb: true,
}).extend({
  /** A connected host has it, so a machine can open now. */
  available: z.boolean(),
  hosts: z.array(
    System.pick({
      state: true,
      build: true,
      error: true,
      builtAt: true,
      expiresAt: true,
      source: true,
      diskMb: true,
    }).extend({
      id: Id,
      name: z.string(),
      connected: z.boolean(),
      /** False when an admin turned the host off for new machines. */
      enabled: z.boolean(),
    }),
  ),
});
export type SystemOffer = z.infer<typeof SystemOffer>;

/** A file on its way into a machine. It is deleted after some hours. */
export const Upload = z.object({
  id: Id,
  name: z.string(),
  size: Count,
  sha256: z.string(),
  deletedAt: Time,
});
export type Upload = z.infer<typeof Upload>;
