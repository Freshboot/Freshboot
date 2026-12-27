import { createHash } from "node:crypto";
import { and, asc, desc, eq, gt, gte, lt, lte } from "drizzle-orm";
import type { z } from "zod";
import type {
  AuditAction,
  AuditCheck,
  AuditEntry,
  AuditExport,
  AuditQuery,
} from "../../types/audit.ts";
import type { Caller } from "../auth/permissions.ts";
import { atomic, type Db } from "../db/database.ts";
import { auditHead, auditLog, auditStart } from "./tables.ts";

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

type Filter = Omit<z.output<typeof AuditExport>, "format">;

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

  private matching(query: Filter) {
    const { user, action, target, ok, from, to } = query;
    return and(
      user === undefined ? undefined : eq(auditLog.userId, user),
      action === undefined ? undefined : eq(auditLog.action, action),
      target === undefined ? undefined : eq(auditLog.targetId, target),
      ok === undefined ? undefined : eq(auditLog.ok, ok),
      from === undefined ? undefined : gte(auditLog.time, utc(from)),
      to === undefined ? undefined : lte(auditLog.time, utc(to)),
    );
  }

  /** Newest first. */
  list(query: z.output<typeof AuditQuery>) {
    const { limit, cursor } = query;
    const rows = this.db
      .select()
      .from(auditLog)
      .where(
        and(
          cursor === undefined ? undefined : lt(auditLog.id, cursor),
          this.matching(query),
        ),
      )
      .orderBy(desc(auditLog.id))
      .limit(limit + 1)
      .all();
    const items = rows.slice(0, limit).map(toEntry);
    const more = rows.length > limit;
    return { items, next: more ? String(items.at(-1)?.id) : null };
  }

  /** All that fits, oldest first, in pieces so it never is in memory at once. */
  *export(query: Filter): Generator<(AuditEntry & { hash: string })[]> {
    let last = 0;
    for (;;) {
      const rows = this.db
        .select()
        .from(auditLog)
        .where(and(gt(auditLog.id, last), this.matching(query)))
        .orderBy(asc(auditLog.id))
        .limit(BATCH)
        .all();
      last = rows.at(-1)?.id ?? 0;
      if (rows.length > 0) {
        yield rows.map((row) => ({ ...toEntry(row), hash: row.hash }));
      }
      if (rows.length < BATCH) return;
    }
  }

  /**
   * Removes entries older than this. The hash of the last one that goes stays,
   * so the rest can still be checked.
   */
  trim(before: Date): void {
    const time = before.toISOString();
    const removed = atomic(this.db, () => {
      // Only from the start, a log with a hole could not be checked.
      const next = this.db
        .select({ id: auditLog.id })
        .from(auditLog)
        .where(gte(auditLog.time, time))
        .orderBy(asc(auditLog.id))
        .limit(1)
        .get();
      const last = this.db
        .select({ id: auditLog.id, hash: auditLog.hash })
        .from(auditLog)
        .where(
          and(
            lt(auditLog.time, time),
            next === undefined ? undefined : lt(auditLog.id, next.id),
          ),
        )
        .orderBy(desc(auditLog.id))
        .limit(1)
        .get();
      if (!last) return 0;
      this.db
        .insert(auditStart)
        .values({ one: 1, ...last })
        .onConflictDoUpdate({ target: auditStart.one, set: last })
        .run();
      return this.db.delete(auditLog).where(lte(auditLog.id, last.id)).run()
        .changes;
    });
    if (removed === 0) return;
    this.write(
      { caller: { kind: "command" }, client: null },
      { action: "audit.trimmed", details: { entries: removed, before: time } },
    );
  }

  /** Goes through the whole log and compares every hash. */
  check(): z.infer<typeof AuditCheck> {
    const head = this.db.select().from(auditHead).get();
    const start = this.db.select().from(auditStart).get();
    const begin = start?.id ?? 0;
    let last = { id: begin, hash: start?.hash ?? START };
    const result = (brokenAt: number | null) => ({
      ok: brokenAt === null,
      checked: last.id - begin,
      from: begin + 1,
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
    const complete = head
      ? head.id === last.id && head.hash === last.hash
      : last.id === 0;
    return result(complete ? null : last.id + 1);
  }
}
