/** The audit log: who did what, to what, from where and if it worked. */
import { z } from "zod";
import { Id, Time } from "./common.ts";

/** Everything that is written down. Add a line for a new one. */
export const auditActions = [
  "account.created",
  "account.changed",
  "account.deleted",
  "account.password_changed",
  "account.reset_link_created",
  "account.password_reset",
  "account.second_step_on",
  "account.second_step_off",
  "account.second_step_reset",
  "account.backup_codes_made",
  "account.backup_code_used",
  "account.wrong_code",
  "account.sso_linked",
  "account.sso_unlinked",
  "session.started",
  "session.ended",
  "invite.created",
  "invite.deleted",
  "key.created",
  "key.deleted",
  "agent.called",
  "settings.changed",
  "sso_provider.changed",
  "sso_provider.deleted",
  "metrics.changed",
  "audit.exported",
  "audit.trimmed",
  "diagnostics.downloaded",
  "host.join_created",
  "host.join_deleted",
  "host.joined",
  "host.changed",
  "host.removed",
  "system.build_started",
  "system.update_started",
  "system.build_cancelled",
  "system.deleted",
  "test.created",
  "test.changed",
  "test.closed",
  "test.network_changed",
  "test.deleted",
  "results.removed",
  "test.downloaded",
  "machine.opened",
  "machine.wiped",
  "machine.closed",
  "machine.extended",
  "machine.network_changed",
  "app.changed",
  "app.deleted",
  "build.added",
  "build.changed",
  "build.deleted",
  "github_token.changed",
  "follow.changed",
  "follow.removed",
  "webhook.changed",
  "share.created",
  "share.used",
  "share.revoked",
] as const;
export const AuditAction = z.enum(auditActions);
export type AuditAction = z.infer<typeof AuditAction>;

export const AuditEntry = z.object({
  id: z.int().positive(),
  time: Time,
  /** Null when nobody was signed in, or for a command on the server. */
  userId: Id.nullable(),
  /** The name at that time. */
  username: z.string().nullable(),
  /** "link" is somebody who opened a shared link. */
  via: z.enum(["session", "key", "dev", "command", "link", "signed_out"]),
  /** An open string, a newer server may have written others. */
  action: z.string(),
  target: z
    .object({ type: z.string(), id: z.string(), name: z.string() })
    .nullable(),
  details: z.record(z.string(), z.unknown()),
  address: z.string().nullable(),
  ok: z.boolean(),
});
export type AuditEntry = z.infer<typeof AuditEntry>;

export const AuditQuery = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
  cursor: z.coerce.number().int().positive().optional(),
  user: Id.optional(),
  action: AuditAction.optional(),
  /** The id of the thing it was done to. */
  target: z.string().max(100).optional(),
  ok: z.stringbool().optional(),
  from: Time.optional(),
  to: Time.optional(),
});

/** Everything that fits the filter, oldest first. */
export const AuditExport = AuditQuery.omit({
  limit: true,
  cursor: true,
}).extend({ format: z.enum(["csv", "jsonl"]) });

/** Whether the log is still as it was written. */
export const AuditCheck = z.object({
  ok: z.boolean(),
  checked: z.int(),
  /** The oldest entry that is there. Older ones were removed for their age. */
  from: z.int(),
  /** The first entry that does not fit the ones before it. */
  brokenAt: z.int().nullable(),
  /** Hash of the newest entry. Keep it elsewhere to compare later. */
  head: z.string().nullable(),
});
