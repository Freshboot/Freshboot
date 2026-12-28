/**
 * What is different in a machine from a clean copy of its system. A host writes
 * it as text with one JSON object in each line: first the summary, then an entry
 * for each thing. See "Changes" in ARCHITECTURE.md.
 */
import { z } from "zod";
import { Count, Id, Time } from "./common.ts";

export const CHANGES_FORMAT = "freshboot.changes";
/** It only goes up when something changes that breaks a reader. */
export const CHANGES_VERSION = 1;

export const ChangeKind = z.enum(["added", "changed", "removed"]);
export type ChangeKind = z.infer<typeof ChangeKind>;

/** In the order they are shown. */
export const ChangeSection = z.enum([
  "programs",
  "services",
  "drivers",
  "startup",
  "tasks",
  "environment",
  "firewall",
  "certificates",
  "handlers",
  "extensions",
  "accounts",
  "files",
  "folders",
  "settings",
]);
export type ChangeSection = z.infer<typeof ChangeSection>;

/** Things to look at. They don't say that something is bad. */
export const ChangeMark = z.enum([
  "starts_by_itself",
  "runs_as_system",
  "certificate",
  "path",
  "firewall_port",
  "setuid",
  "software_source",
  "driver",
]);
export type ChangeMark = z.infer<typeof ChangeMark>;

/**
 * Why an entry is hidden:
 *
 * - idle: it also changes in a machine that nobody uses
 * - system: the system notes it for itself, like a cache
 * - freshboot: Freshboot did it, like copying the installer
 */
export const ChangeHidden = z.enum(["idle", "system", "freshboot"]);
export type ChangeHidden = z.infer<typeof ChangeHidden>;

const Text = z.string().max(100_000);

export const ChangeEntry = z.object({
  section: ChangeSection,
  change: ChangeKind,
  /** A path, the name of a program or service, or what a program opens. */
  name: Text,
  /** The name for people, when there is another one. */
  title: Text.optional(),
  /** Bytes, for files. `wasSize` is the size before a change. */
  size: Count.optional(),
  wasSize: Count.optional(),
  /** The version, command, target or content, and what it was before. */
  value: Text.optional(),
  was: Text.optional(),
  /** When a service or task runs, and as whom. */
  start: Text.optional(),
  account: Text.optional(),
  /** It is in the profile of a person, where programs leave things on purpose. */
  personal: z.boolean().optional(),
  /** The program it belongs to. Only there when the system knows it. */
  by: Text.optional(),
  marks: z.array(ChangeMark).optional(),
  /** What an app on Android asks for. */
  permissions: z.array(Text).max(1000).optional(),
  /** Why it is hidden. Missing means it is not. */
  hidden: ChangeHidden.optional(),
});
export type ChangeEntry = z.infer<typeof ChangeEntry>;

const Counts = z.object({ added: Count, changed: Count, removed: Count });
export type ChangeCounts = z.infer<typeof Counts>;

/** The first line. It counts everything that is not hidden. */
export const ChangeSummary = z.object({
  format: z.literal(CHANGES_FORMAT),
  version: z.literal(CHANGES_VERSION),
  system: z.string().max(100),
  family: z.enum(["windows", "linux", "android"]),
  at: Time,
  /** How long the machine needed to list everything. */
  tookMs: Count,
  total: Counts,
  /** Sections without anything are missing. */
  sections: z.partialRecord(ChangeSection, Counts),
  addedBytes: Count,
  removedBytes: Count,
  marks: z.partialRecord(ChangeMark, Count),
  /** How much of the total is in the profile of a person. */
  personal: Counts,
  /** How many entries are hidden, by the reason. */
  hidden: z.partialRecord(ChangeHidden, Count),
  /** There was more than fits. The counts have everything. */
  truncated: z.boolean(),
});
export type ChangeSummary = z.infer<typeof ChangeSummary>;

/**
 * How an entry compares with the other list:
 *
 * - new: only this one has it
 * - gone: only the other one has it
 * - different: both have it, with another size, value or time to start
 */
export const Compared = z.enum(["new", "gone", "different"]);
export type Compared = z.infer<typeof Compared>;

const flag = z.enum(["true", "false"]).transform((text) => text === "true");

/** Which entries somebody wants. */
export const ChangeFilter = z.object({
  section: ChangeSection.optional(),
  change: ChangeKind.optional(),
  mark: ChangeMark.optional(),
  /** Only those in the profile of a person, or only the others. */
  personal: flag.optional(),
  /** Words that have to be in it. */
  q: z.string().trim().max(200).optional(),
  /** With the hidden ones. */
  hidden: flag.default(false),
  /**
   * Another list of changes, like the one of an earlier version. Then only what
   * is different between the two comes, see `compared`.
   */
  against: Id.optional(),
  /** Only with `against`. */
  compared: Compared.optional(),
});
export type ChangeFilter = z.output<typeof ChangeFilter>;

export const ChangePageQuery = ChangeFilter.extend({
  /** Skips this many. */
  after: z.coerce.number().int().min(0).default(0),
  limit: z.coerce.number().int().min(1).max(1000).default(200),
});

export const ComparedEntry = ChangeEntry.extend({
  /** Only there with `against`. */
  compared: Compared.optional(),
  /** What the other list has, when it is different. */
  other: ChangeEntry.optional(),
});
export type ComparedEntry = z.infer<typeof ComparedEntry>;

export const ChangePage = z.object({
  summary: ChangeSummary,
  entries: z.array(ComparedEntry),
  /** How many fit the filter, and how many of them each section has. */
  count: Count,
  sections: z.partialRecord(ChangeSection, Count),
});
export type ChangePage = z.infer<typeof ChangePage>;

export const ChangeFolder = z.object({
  /** All of the path. A chain of folders with nothing else in them is one. */
  path: z.string(),
  /** What is shown for it, like `Program Files\Example`. */
  name: z.string(),
  /** How many files are in it, also in folders below. */
  files: Counts,
  /** The size of these files. */
  bytes: Count,
});
export type ChangeFolder = z.infer<typeof ChangeFolder>;

export const ChangeTreeQuery = ChangeFilter.omit({
  section: true,
  q: true,
}).extend({
  /** A folder. Missing means the top. */
  path: z.string().max(40_000).optional(),
});

/** What changed right in one folder. */
export const ChangeTree = z.object({
  folders: z.array(ChangeFolder),
  files: z.array(ComparedEntry),
  /** There are more files than are here. */
  more: z.boolean(),
});
export type ChangeTree = z.infer<typeof ChangeTree>;
