/** Following the releases of a repo, webhooks and notices. */
import { z } from "zod";
import { pageOf } from "./api.ts";
import { Count, Id, Time } from "./common.ts";
import { SystemId } from "./systems.ts";

/** The test that is opened for every new build. */
export const FollowTest = z.object({
  systems: z.array(SystemId).min(1).max(20),
  /** How long its machines stay open. */
  minutes: z.int().min(1).max(1440),
});
export type FollowTest = z.infer<typeof FollowTest>;

export const NewFollow = z.strictObject({
  /** A link to the repo. */
  link: z.string().trim().min(1).max(2048),
  prereleases: z.boolean().default(false),
  /** Which tags count, * stands for anything. Empty takes all. */
  tagPattern: z.string().trim().max(100).default(""),
  /**
   * For a private repo. It is stored sealed and never given back. Missing keeps
   * the one there is, null forgets it.
   */
  token: z
    .string()
    .trim()
    .regex(/^[\x21-\x7e]{8,255}$/, "That is not a token")
    .nullable()
    .optional(),
  /** How often it is checked. */
  minutes: z.int().min(5).max(1440).default(15),
  /** Missing only adds new builds. */
  test: FollowTest.nullable().default(null),
});
export type NewFollow = z.output<typeof NewFollow>;

export const Follow = z.object({
  provider: z.enum(["github", "gitlab", "gitea", "forgejo"]),
  repo: z.string(),
  url: z.string(),
  prereleases: z.boolean(),
  tagPattern: z.string(),
  tokenSet: z.boolean(),
  minutes: z.int(),
  test: FollowTest.nullable(),
  checkedAt: Time.nullable(),
  nextAt: Time,
  /** Why the last check did not work, in plain words. */
  error: z.string().nullable(),
  /** How many checks in a row did not work. */
  failures: Count,
  /** Releases whose files are still being added. */
  waiting: z.array(z.string()),
  /** The newest release that became a build. */
  latest: z.object({ tag: z.string(), build: Id }).nullable(),
  /** That the repo moved or a release changed. */
  message: z.string().nullable(),
});
export type Follow = z.infer<typeof Follow>;

export const FollowState = z.object({ follow: Follow.nullable() });

export const WebhookFormat = z.enum(["json", "discord", "slack", "ntfy"]);
export type WebhookFormat = z.infer<typeof WebhookFormat>;

export const NewWebhook = z.strictObject({
  url: z.string().trim().min(1).max(2048),
  format: WebhookFormat,
});

export const Webhook = z.object({
  format: WebhookFormat,
  /** Only the server, the rest of the address is a secret. */
  host: z.string(),
  sentAt: Time.nullable(),
  /** Why the last message did not arrive. */
  error: z.string().nullable(),
});
export type Webhook = z.infer<typeof Webhook>;

export const WebhookState = z.object({ webhook: Webhook.nullable() });

export const noticeKinds = [
  "new_build",
  "test_ready",
  "test_failed",
  "test_not_started",
  "download_failed",
  "release_changed",
  "follow_failing",
  "system_built",
] as const;
export const NoticeKind = z.enum(noticeKinds);
export type NoticeKind = z.infer<typeof NoticeKind>;

/** What a notice names. */
export const NoticeData = z.object({
  app: z.string().optional(),
  /** Of a notice about a system. */
  system: z.string().optional(),
  host: z.string().optional(),
  version: z.string().optional(),
  number: z.int().optional(),
  test: z.string().optional(),
  reason: z.string().optional(),
});
export type NoticeData = z.infer<typeof NoticeData>;

export const Notice = z.object({
  id: Id,
  kind: NoticeKind,
  data: NoticeData,
  /** Where to look in the app. */
  path: z.string(),
  at: Time,
});
export type Notice = z.infer<typeof Notice>;

export const NoticeList = pageOf(Notice);
