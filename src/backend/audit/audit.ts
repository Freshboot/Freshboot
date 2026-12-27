import { createHash } from "node:crypto";
import { and, asc, desc, eq, gt, gte, lt, lte } from "drizzle-orm";
import type { z } from "zod";
import type {
  AuditAction,
  AuditCheck,
  AuditEntry,
  AuditQuery,
} from "../../types/audit.ts";
import type { Caller } from "../auth/permissions.ts";
import { atomic, type Db } from "../db/database.ts";
import { auditHead, auditLog } from "./tables.ts";

/** Who did something and from where. A route context fits. */
export interface Actor {
  caller: Caller | { kind: "command" };
  client: { address: string } | null;
}

interface Written {
  action: AuditAction;
  target?: { type: string; id: string; name: string };
  /** Never put a secret in here. */
  details?: Record<string, unknown>;
  ok?: boolean;
}

type Row = typeof auditLog.$inferSelect;

/** What the first entry has as the hash before it. */
const START = "0".repeat(64);
const BATCH = 1000;

function hashOf(
  before: string,
  { hash: _, ...row }: Omit<Row, "hash"> & { hash?: string },
) {
  const values = [
    row.id,
    row.time,
    row.userId,
    row.username,
    row.via,
    row.action,
    row.targetType,
    row.targetId,
    row.targetName,
    row.details,
    row.address,
    row.ok,
  ];
  return createHash("sha256")
    .update(`${before}\n${JSON.stringify(values)}`)
    .digest("hex");
}

function toEntry(row: Row): AuditEntry {
  const { targetType: type, targetId: id, targetName: name } = row;
  return {
    ...row,
    target:
      type !== null && id !== null && name !== null ? { type, id, name } : null,
    details: JSON.parse(row.details),
  };
}

/** Same instant, same text, so times can be compared as text. */
const utc = (time: string) => new Date(time).toISOString();

/**
 * Writes down what people do. Each entry has a hash over itself and the one
 * before, so a change to an old entry shows.
 */
export class AuditLog {
  private readonly db: Db;

  constructor(db: Db) {
    this.db = db;
  }

  write({ caller, client }: Actor, { action, target, details, ok }: Written) {
    const user = caller.kind === "user" ? caller : null;
    atomic(this.db, () => {
      const head = this.db.select().from(auditHead).get();
      const row = {
        id: (head?.id ?? 0) + 1,
        time: new Date().toISOString(),
        userId: user?.id ?? null,
        username: user?.name ?? null,
        via:
          user?.via.type ??
          (caller.kind === "command"
            ? "command"
            : caller.kind === "guest"
              ? "link"
              : "signed_out"),
        action,
        targetType: target?.type ?? null,
        targetId: target?.id ?? null,
        targetName: target?.name ?? null,
        details: JSON.stringify(details ?? {}),
        address: client?.address ?? null,
        ok: ok ?? true,
      } as const;
      const hash = hashOf(head?.hash ?? START, row);
      this.db
        .insert(auditLog)
        .values({ ...row, hash })
        .run();
      this.db
        .insert(auditHead)
        .values({ one: 1, id: row.id, hash })
        .onConflictDoUpdate({
          target: auditHead.one,
          set: { id: row.id, hash },
        })
        .run();
    });
  }

  /** Newest first. */
  list(query: z.output<typeof AuditQuery>) {
    const { limit, cursor, user, action, target, ok, from, to } = query;
    const rows = this.db
      .select()
      .from(auditLog)
      .where(
        and(
          cursor === undefined ? undefined : lt(auditLog.id, cursor),
          user === undefined ? undefined : eq(auditLog.userId, user),
          action === undefined ? undefined : eq(auditLog.action, action),
          target === undefined ? undefined : eq(auditLog.targetId, target),
          ok === undefined ? undefined : eq(auditLog.ok, ok),
          from === undefined ? undefined : gte(auditLog.time, utc(from)),
          to === undefined ? undefined : lte(auditLog.time, utc(to)),
        ),
      )
      .orderBy(desc(auditLog.id))
      .limit(limit + 1)
      .all();
    const items = rows.slice(0, limit).map(toEntry);
    const more = rows.length > limit;
    return { items, next: more ? String(items.at(-1)?.id) : null };
  }

  /** Goes through the whole log and compares every hash. */
  check(): z.infer<typeof AuditCheck> {
    const head = this.db.select().from(auditHead).get();
    let last = { id: 0, hash: START };
    const result = (brokenAt: number | null) => ({
      ok: brokenAt === null,
      checked: last.id,
      brokenAt,
      head: head?.hash ?? null,
    });
    for (;;) {
      const rows = this.db
        .select()
        .from(auditLog)
        .where(gt(auditLog.id, last.id))
        .orderBy(asc(auditLog.id))
        .limit(BATCH)
        .all();
      for (const row of rows) {
        const fits =
          row.id === last.id + 1 && row.hash === hashOf(last.hash, row);
        if (!fits) return result(last.id + 1);
        last = row;
      }
      if (rows.length < BATCH) break;
    }
    const complete =
      (head?.id ?? 0) === last.id && (head?.hash ?? START) === last.hash;
    return result(complete ? null : last.id + 1);
  }
}
