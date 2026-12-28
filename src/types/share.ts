/** Shapes of links that share something, and what a guest gets to see. */
import { z } from "zod";
import { Count, Id, Time } from "./common.ts";
import { SystemId } from "./systems.ts";
import { KeptFile, Machine, Person, Test } from "./tests.ts";

/** What a result can show. The owner picks for each link. */
export const shareParts = [
  "screenshots",
  "video",
  "logs",
  "changes",
  "sites",
] as const;
export const SharePart = z.enum(shareParts);
export type SharePart = z.infer<typeof SharePart>;

/** The part each kind of kept file belongs to. */
export const partOf: Record<KeptFile["kind"], SharePart> = {
  screenshot: "screenshots",
  recording: "video",
  log: "logs",
  changes: "changes",
};

const Shows = z.array(SharePart).max(shareParts.length);

const live = {
  kind: z.literal("live"),
  test: Id,
  /** Only this machine. Missing means all of the test. */
  machine: Id.optional(),
  /** Whoever opens it may also use the machine, not only watch. */
  control: z.boolean().default(false),
  /**
   * What the link shows once the machine is closed. Null ends the link then.
   */
  after: Shows.nullable().default(null),
};
const result = {
  kind: z.literal("result"),
  test: Id,
  machine: Id.optional(),
  /** Logs can hold private data. */
  shows: Shows,
};
const fresh = {
  kind: z.literal("fresh"),
  build: Id,
  systems: z.array(SystemId).min(1).max(10),
  /** What the machines may reach. Whoever opens the link can't change it. */
  network: z.enum(["internet", "off"]).default("internet"),
  /** How long a machine stays open at most. */
  minutes: z.int().min(1).max(43_200).default(60),
  /** Machines of this link that are open at the same time. */
  atOnce: z.int().min(1).max(100).default(5),
  /** How often it can be opened in total. */
  starts: z.int().min(1).max(10_000).default(50),
  /** How often it can be opened from one address. */
  startsPerAddress: z.int().min(1).max(10_000).default(10),
  /** Also people without an account. An admin has to allow that. */
  anyone: z.boolean().default(false),
};

/** What a link lets people do. */
export const ShareTerms = z.discriminatedUnion("kind", [
  z.object(live),
  z.object(result),
  z.object(fresh),
]);
export type ShareTerms = z.output<typeof ShareTerms>;

const more = {
  /** Missing means a day for a live link and a week for others. */
  hours: z.int().min(1).max(87_600).optional(),
  password: z.string().min(8).max(200).optional(),
};
export const NewShare = z.discriminatedUnion("kind", [
  z.strictObject({ ...live, ...more }),
  z.strictObject({ ...result, ...more }),
  z.strictObject({ ...fresh, ...more }),
]);
export type NewShare = z.output<typeof NewShare>;

/** A link as the person who made it sees it. */
export const Share = z.object({
  id: Id,
  /** The name of what it shares. */
  name: z.string(),
  terms: ShareTerms,
  by: Person.nullable(),
  /** False while a setting or a lost right stops it. */
  works: z.boolean(),
  password: z.boolean(),
  createdAt: Time,
  expiresAt: Time,
  lastUsedAt: Time.nullable(),
  /** Browsers that opened it. */
  guests: Count,
  /** How often it opened new machines. */
  starts: Count,
});
export type Share = z.infer<typeof Share>;

/** What an admin allows. */
export const ShareRules = z.object({
  /** People without an account can open links. */
  guests: z.boolean(),
  /** Also those that open new machines. */
  freshForAnyone: z.boolean(),
  /** The longest a link works. */
  maxDays: z.int(),
});
export type ShareRules = z.infer<typeof ShareRules>;

export const CreatedShare = z.object({
  share: Share,
  /** Shown this once. Without a public address in the settings only a path. */
  link: z.string(),
});

/** A name people see. No characters that hide or reorder text. */
export const GuestName = z
  .string()
  .trim()
  .min(1)
  .max(40)
  .regex(/^[^\p{C}\p{Zl}\p{Zp}]+$/u);

export const OpenShare = z.strictObject({
  /** What comes after the # in the link. */
  token: z.string().max(200),
  password: z.string().max(200).optional(),
});

/** A machine without who runs it, where, and for whom. */
export const SharedMachine = Machine.pick({
  id: true,
  test: true,
  system: true,
  state: true,
  lost: true,
  closeAsked: true,
  failure: true,
  progress: true,
  createdAt: true,
  closesAt: true,
  closingSoon: true,
  endedAt: true,
  control: true,
  viewers: true,
}).extend({
  app: z
    .object({ name: z.string(), version: z.string().nullable() })
    .nullable(),
  /** This guest may use it. */
  mayControl: z.boolean(),
});
export type SharedMachine = z.infer<typeof SharedMachine>;

export const SharedFile = KeptFile.pick({
  id: true,
  machine: true,
  run: true,
  kind: true,
  name: true,
  type: true,
  size: true,
  at: true,
  state: true,
  moment: true,
});
export type SharedFile = z.infer<typeof SharedFile>;

/** Everything a guest page shows. */
export const Shared = z.object({
  id: Id,
  kind: z.enum(["live", "result", "fresh"]),
  name: z.string(),
  /** Who shared it. */
  by: z.string(),
  expiresAt: Time,
  control: z.boolean(),
  shows: z.array(SharePart),
  you: z.object({
    name: z.string(),
    /** Someone with an account keeps their name. */
    guest: z.boolean(),
  }),
  /** Null until this guest opened machines with a fresh link. */
  test: Test.pick({
    id: true,
    name: true,
    state: true,
    createdAt: true,
    endedAt: true,
  })
    .extend({ machines: z.array(SharedMachine) })
    .nullable(),
  files: z.array(SharedFile),
  /** What a fresh link opens. */
  offer: z
    .object({
      app: z.string(),
      version: z.string().nullable(),
      systems: z.array(Machine.shape.system),
      network: z.enum(["internet", "off"]),
      minutes: z.int(),
    })
    .nullable(),
});
export type Shared = z.infer<typeof Shared>;
