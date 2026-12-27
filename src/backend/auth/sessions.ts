import { and, desc, eq, lte, ne, or } from "drizzle-orm";
import type { Session } from "../../types/accounts.ts";
import { hashToken, newId, newToken } from "../crypto/tokens.ts";
import type { Db } from "../db/database.ts";
import type { Client } from "../http/addresses.ts";
import type { Settings } from "../settings/settings.ts";
import { users, type UserRow } from "../users/tables.ts";
import { sessions } from "./tables.ts";

export const DAY_MS = 24 * 60 * 60_000;
/** How exact "last seen" is. Not every request should write. */
const SEEN_MS = 60_000;

type Row = typeof sessions.$inferSelect;

/** Signed in browsers. The database only has a hash of each token. */
export class Sessions {
  private readonly db: Db;
  private readonly settings: Settings;
  private readonly ended: () => void;

  /** `ended` is called when a session may be gone. */
  constructor(db: Db, settings: Settings, ended: () => void) {
    this.db = db;
    this.settings = settings;
    this.ended = ended;
  }

  create(
    userId: string,
    client: Client,
    userAgent = "",
  ): { id: string; token: string } {
    const token = newToken();
    const now = new Date().toISOString();
    const id = newId("s");
    this.db
      .insert(sessions)
      .values({
        id,
        userId,
        tokenHash: hashToken(token),
        createdAt: now,
        lastSeenAt: now,
        address: client.address,
        userAgent: userAgent.slice(0, 300),
      })
      .run();
    return { id, token };
  }

  /** The session with this token and its account, when both still count. */
  use(token: string, client: Client): { id: string; user: UserRow } | null {
    const found = this.load(eq(sessions.tokenHash, hashToken(token)));
    if (!found) return null;
    const { session, user } = found;
    if (Date.now() - Date.parse(session.lastSeenAt) > SEEN_MS) {
      const lastSeenAt = new Date().toISOString();
      this.db
        .update(sessions)
        .set({ lastSeenAt, address: client.address })
        .where(eq(sessions.id, session.id))
        .run();
      this.db
        .update(users)
        .set({ lastSeenAt })
        .where(eq(users.id, user.id))
        .run();
    }
    return { id: session.id, user };
  }

  /** The account of a session, or null when the session is over. */
  userOf(id: string): UserRow | null {
    return this.load(eq(sessions.id, id))?.user ?? null;
  }

  private load(where: ReturnType<typeof eq>) {
    const row = this.db
      .select({ session: sessions, user: users })
      .from(sessions)
      .innerJoin(users, eq(users.id, sessions.userId))
      .where(where)
      .get();
    return row && !row.user.disabled && this.counts(row.session) ? row : null;
  }

  private limits() {
    return {
      idle: this.settings.get("sessions.idleDays") * DAY_MS,
      max: this.settings.get("sessions.maxDays") * DAY_MS,
    };
  }

  private counts({ createdAt, lastSeenAt }: Row): boolean {
    const { idle, max } = this.limits();
    const now = Date.now();
    return (
      now - Date.parse(lastSeenAt) < idle && now - Date.parse(createdAt) < max
    );
  }

  /** Newest first. */
  list(userId: string, currentId: string | null): Session[] {
    const { max } = this.limits();
    return this.db
      .select()
      .from(sessions)
      .where(eq(sessions.userId, userId))
      .orderBy(desc(sessions.createdAt), desc(sessions.id))
      .all()
      .filter((session) => this.counts(session))
      .map((session) => ({
        ...session,
        endsAt: new Date(Date.parse(session.createdAt) + max).toISOString(),
        current: session.id === currentId,
      }));
  }

  /** Says if there was one. */
  end(userId: string, id: string): boolean {
    const { changes } = this.db
      .delete(sessions)
      .where(and(eq(sessions.id, id), eq(sessions.userId, userId)))
      .run();
    this.ended();
    return changes > 0;
  }

  /** Ends all sessions of an account, or all but one. */
  endAll(userId: string, except = ""): number {
    const { changes } = this.db
      .delete(sessions)
      .where(and(eq(sessions.userId, userId), ne(sessions.id, except)))
      .run();
    this.ended();
    return changes;
  }

  /** Deletes what is over. */
  clean(): void {
    const { idle, max } = this.limits();
    const before = (ms: number) => new Date(Date.now() - ms).toISOString();
    this.db
      .delete(sessions)
      .where(
        or(
          lte(sessions.lastSeenAt, before(idle)),
          lte(sessions.createdAt, before(max)),
        ),
      )
      .run();
  }
}
