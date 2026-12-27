import { and, desc, eq, gt, lte } from "drizzle-orm";
import type { Invite, LinkInfo, Role } from "../../types/accounts.ts";
import { hashToken, newId, newToken } from "../crypto/tokens.ts";
import { atomic, type Db } from "../db/database.ts";
import { Problem } from "../http/errors.ts";
import type { Settings } from "../settings/settings.ts";
import { users } from "../users/tables.ts";
import { DAY_MS } from "./sessions.ts";
import { oneTimeLinks } from "./tables.ts";

const RESET_MS = DAY_MS;

/** Links that work once: invites, and links to set a new password. */
export class OneTimeLinks {
  private readonly db: Db;
  private readonly settings: Settings;

  constructor(db: Db, settings: Settings) {
    this.db = db;
    this.settings = settings;
  }

  invite(role: Role, days: number, createdBy: string) {
    const { id, ...link } = this.create(
      { kind: "invite", role, createdBy },
      days * DAY_MS,
    );
    const invite = this.invites().find((one) => one.id === id);
    if (!invite) throw new Error("the new invite is not there");
    return { ...link, invite };
  }

  /** A new link makes the ones before it for the same account useless. */
  reset(userId: string, createdBy: string | null) {
    return atomic(this.db, () => {
      this.forget(userId);
      const { link, expiresAt } = this.create(
        { kind: "reset", userId, createdBy },
        RESET_MS,
      );
      return { link, expiresAt };
    });
  }

  private create(
    values: {
      kind: LinkInfo["kind"];
      role?: Role;
      userId?: string;
      createdBy: string | null;
    },
    lastsMs: number,
  ) {
    const token = newToken();
    const id = newId("l");
    const now = Date.now();
    const expiresAt = new Date(now + lastsMs).toISOString();
    this.db
      .insert(oneTimeLinks)
      .values({
        ...values,
        id,
        tokenHash: hashToken(token),
        createdAt: new Date(now).toISOString(),
        expiresAt,
      })
      .run();
    // After the #, so the token is never in the log of a proxy.
    const base = this.settings.get("server.publicUrl") ?? "";
    return { id, link: `${base}/${values.kind}#${token}`, expiresAt };
  }

  /** What a link is for. Throws when it was used, deleted or is too old. */
  check(token: string): LinkInfo & { userId: string | null } {
    const row = this.db
      .select({ link: oneTimeLinks, username: users.username })
      .from(oneTimeLinks)
      .leftJoin(users, eq(users.id, oneTimeLinks.userId))
      .where(
        and(
          eq(oneTimeLinks.tokenHash, hashToken(token)),
          gt(oneTimeLinks.expiresAt, new Date().toISOString()),
        ),
      )
      .get();
    const { role, userId, expiresAt } = row?.link ?? {};
    if (expiresAt && role) {
      return { kind: "invite", role, expiresAt, userId: null };
    }
    if (expiresAt && userId && row?.username) {
      return { kind: "reset", username: row.username, expiresAt, userId };
    }
    throw new Problem("link_not_valid", "This link is used or too old");
  }

  /** Uses up a link. Call it in the same transaction as what it is for. */
  use(token: string): void {
    this.check(token);
    this.db
      .delete(oneTimeLinks)
      .where(eq(oneTimeLinks.tokenHash, hashToken(token)))
      .run();
  }

  /** Deletes the links to set a new password for an account. */
  forget(userId: string): void {
    this.db.delete(oneTimeLinks).where(eq(oneTimeLinks.userId, userId)).run();
  }

  /** Open invites, newest first. */
  invites(): Invite[] {
    return this.db
      .select({ link: oneTimeLinks, createdBy: users.username })
      .from(oneTimeLinks)
      .leftJoin(users, eq(users.id, oneTimeLinks.createdBy))
      .where(
        and(
          eq(oneTimeLinks.kind, "invite"),
          gt(oneTimeLinks.expiresAt, new Date().toISOString()),
        ),
      )
      .orderBy(desc(oneTimeLinks.createdAt), desc(oneTimeLinks.id))
      .all()
      .flatMap(({ link: { role, ...link }, createdBy }) =>
        role ? [{ ...link, role, createdBy }] : [],
      );
  }

  removeInvite(id: string): void {
    const { changes } = this.db
      .delete(oneTimeLinks)
      .where(and(eq(oneTimeLinks.id, id), eq(oneTimeLinks.kind, "invite")))
      .run();
    if (!changes) throw new Problem("not_found", "There is no such invite");
  }

  clean(): void {
    this.db
      .delete(oneTimeLinks)
      .where(lte(oneTimeLinks.expiresAt, new Date().toISOString()))
      .run();
  }
}
