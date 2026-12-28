/** Shapes of apps, their builds and the files of a build. */
import { z } from "zod";
import { Count, ErrorBody, Id, Time } from "./common.ts";
import { FileName, InstallMode } from "./host-protocol.ts";
import { SystemId } from "./systems.ts";
import { Person, TestState } from "./tests.ts";

export const PackageKind = z.enum([
  "exe",
  "msi",
  "msix",
  "appx",
  "zip",
  "tar",
  "deb",
  "rpm",
  "appimage",
  "flatpak",
  "snap",
  "apk",
  "apks",
  "xapk",
  "apkm",
  "aab",
  /** A program on its own, like a Go tool. */
  "binary",
  "other",
]);
export type PackageKind = z.infer<typeof PackageKind>;

/** What kind of installer an exe is. "program" is not an installer. */
export const InstallerKind = z.enum([
  "nsis",
  "inno",
  "wix",
  "squirrel",
  "installshield",
  "program",
]);
export type InstallerKind = z.infer<typeof InstallerKind>;

export const Os = z.enum(["windows", "linux", "android", "macos", "other"]);
export type Os = z.infer<typeof Os>;

/** "universal" runs on everything the OS runs on. */
export const Arch = z.enum([
  "x86_64",
  "x86",
  "arm64",
  "arm",
  "universal",
  "other",
]);
export type Arch = z.infer<typeof Arch>;

const Text = z.string().max(500);

/** What is known about a file. Null is not known. */
export const FileInfo = z.object({
  kind: PackageKind,
  installer: InstallerKind.nullable(),
  os: Os.nullable(),
  arch: Arch.nullable(),
  /** The name of the app inside. */
  name: Text.nullable(),
  /** Like a package name or a product code. */
  identifier: Text.nullable(),
  version: Text.nullable(),
  /** The oldest system it runs on, as the file says it. */
  minOs: Text.nullable(),
});
export type FileInfo = z.infer<typeof FileInfo>;

/**
 * - remote: it is listed, but not downloaded because no system needs it
 * - fetching: on its way
 * - ready: here, checked and read
 * - failed: it did not work, see error
 */
export const BuildFileState = z.enum(["remote", "fetching", "ready", "failed"]);
export type BuildFileState = z.infer<typeof BuildFileState>;

export const BuildFile = z.object({
  id: Id,
  name: z.string(),
  /** Null while nobody knows. */
  size: Count.nullable(),
  sha256: z.string().nullable(),
  state: BuildFileState,
  error: ErrorBody.nullable(),
  /** Where it came from. Null for an upload. */
  url: z.string().nullable(),
  info: FileInfo,
});
export type BuildFile = z.infer<typeof BuildFile>;

/** Which file of a build goes on a system, and why. */
export const Pick = z.object({
  system: SystemId,
  /** Null when no file works there. */
  file: Id.nullable(),
  why: z.string(),
  /** A person picked it. */
  chosen: z.boolean(),
});
export type Pick = z.infer<typeof Pick>;

export const BuildSource = z.object({
  kind: z.enum([
    "upload",
    "link",
    "github",
    "gitlab",
    "gitea",
    "forgejo",
    "web",
  ]),
  /** What was typed. Null for an upload. */
  url: z.string().nullable(),
  /** For a release: owner/name. */
  repo: z.string().nullable(),
  tag: z.string().nullable(),
});
export type BuildSource = z.infer<typeof BuildSource>;

/**
 * A line of text from a CI run. A fork picks names of branches and people, so
 * nothing that hides or reorders text gets in.
 */
const Label = z
  .string()
  .min(1)
  .regex(/^[^\p{C}\p{Zl}\p{Zp}]+$/u);

/** Where a build that a CI job made came from. */
export const BuildCi = z.strictObject({
  /** Like owner/name. */
  repo: Label.max(200),
  /**
   * The number of a pull or merge request. The app keeps only the newest
   * ready build of each, and removes it some days after the last one.
   */
  pullRequest: z.int().min(1).max(2_000_000_000).nullable().default(null),
  branch: Label.max(255).nullable().default(null),
  commit: z
    .string()
    .regex(/^[0-9a-f]{7,64}$/)
    .nullable()
    .default(null),
  author: Label.max(100).nullable().default(null),
  /** A link back to the pull request or the run. */
  url: z
    .url({ protocol: /^https?$/ })
    .max(2048)
    .nullable()
    .default(null),
});
export type BuildCi = z.output<typeof BuildCi>;

export const BuildState = z.enum(["fetching", "ready", "failed"]);
export type BuildState = z.infer<typeof BuildState>;

export const Build = z.object({
  id: Id,
  app: z.object({ id: Id, name: z.string() }),
  /** Counts from 1 for each app. */
  number: z.int(),
  version: z.string().nullable(),
  /** The release notes, as plain text. */
  notes: z.string(),
  state: BuildState,
  error: ErrorBody.nullable(),
  /** While it downloads. Total is null when the server does not say. */
  progress: z.object({ done: Count, total: Count.nullable() }).nullable(),
  /** The address a web build opens. */
  url: z.string().nullable(),
  source: BuildSource,
  /** Null when no CI job made it. */
  ci: BuildCi.nullable(),
  files: z.array(BuildFile),
  picks: z.array(Pick),
  createdAt: Time,
  by: Person.nullable(),
});
export type Build = z.infer<typeof Build>;

export const OpenSettings = z.object({
  mode: InstallMode,
  /** Given to the installer. */
  arguments: z.array(z.string().max(4096)).max(100),
  /**
   * What to open after the install: the name of an app it added, or a path.
   * Null takes the best match.
   */
  open: z.string().min(1).max(1024).nullable(),
  /** How long to look for a window of the app. */
  waitSeconds: z.int().min(1).max(600),
});
export type OpenSettings = z.infer<typeof OpenSettings>;

export const defaultOpenSettings: OpenSettings = {
  mode: "quiet",
  arguments: [],
  open: null,
  waitSeconds: 60,
};

export const App = z.object({
  id: Id,
  name: z.string(),
  owner: Person.nullable(),
  private: z.boolean(),
  /** True when GET /apps/:id/icon gives a picture. */
  icon: z.boolean(),
  /** How many builds are kept. Null keeps all. */
  keepBuilds: z.int().nullable(),
  builds: Count,
  /** Of all files of all builds. */
  size: Count,
  newest: z
    .object({
      id: Id,
      number: z.int(),
      version: z.string().nullable(),
      state: BuildState,
      createdAt: Time,
    })
    .nullable(),
  /** Systems the newest build has something for. */
  covers: z.array(SystemId),
  lastTest: z
    .object({
      id: Id,
      name: z.string(),
      state: TestState,
      createdAt: Time,
    })
    .nullable(),
  /** Settings of the systems that differ from the defaults. */
  install: z.record(SystemId, OpenSettings),
  /** The repo new releases come from. Null when the app follows none. */
  follow: z.object({ repo: z.string(), failing: z.boolean() }).nullable(),
  createdAt: Time,
});
export type App = z.infer<typeof App>;

export const AppChange = z.strictObject({
  name: z.string().trim().min(1).max(100).optional(),
  private: z.boolean().optional(),
  keepBuilds: z.int().min(1).max(1000).nullable().optional(),
});
export type AppChange = z.infer<typeof AppChange>;

export const NewBuild = z
  .strictObject({
    /** A link, a GitHub repo or release, or a web address. */
    link: z.string().trim().min(1).max(2048).optional(),
    /** Ids of finished app uploads. */
    uploads: z.array(Id).min(1).max(50).optional(),
    /** Adds the build to this app. Missing finds the app or makes one. */
    app: Id.optional(),
    /** Adds it to your app of this name, and makes one if you have none. */
    name: z.string().trim().min(1).max(100).optional(),
    /** The version of this build. Missing reads it from the files. */
    version: z.string().trim().min(1).max(64).optional(),
    /** For a new app: only you and admins can see it. */
    private: z.boolean().default(false),
    /** "web" opens the link in the browser of a machine, whatever it is. */
    as: z.literal("web").optional(),
    /** Said by a CI job, about the run that made these files. */
    ci: BuildCi.optional(),
  })
  .refine(({ link, uploads }) => (link === undefined) !== !uploads, {
    message: "Give a link or uploads",
  })
  .refine(({ app, name }) => app === undefined || name === undefined, {
    message: "Give app or name, not both",
  });
export type NewBuild = z.output<typeof NewBuild>;

/** The most one piece of an upload can be. */
export const CHUNK_BYTES = 8 * 1024 * 1024;

export const NewAppUpload = z.strictObject({
  name: FileName,
  size: z.int().min(1),
});

export const AppUpload = z.object({
  id: Id,
  name: z.string(),
  size: Count,
  /** How much is here. Go on from there. */
  offset: Count,
  chunkSize: Count,
});
export type AppUpload = z.infer<typeof AppUpload>;

export const StorageUse = z.object({ usedBytes: Count, limitBytes: Count });
export type StorageUse = z.infer<typeof StorageUse>;

export const GitHubToken = z.object({ set: z.boolean() });

export const NewGitHubToken = z.strictObject({
  /** A personal access token. It is stored sealed and never shown again. */
  token: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9_]{20,255}$/, "That is not a GitHub token"),
});

export const PickChange = z.strictObject({
  /** Null goes back to the automatic choice. */
  file: Id.nullable(),
});
