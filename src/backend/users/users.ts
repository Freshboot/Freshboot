import { and, asc, count, eq, ne, type SQL } from "drizzle-orm";
import type { Role, User, UserChange } from "../../types/accounts.ts";
import { can } from "../auth/permissions.ts";
import { newId } from "../crypto/tokens.ts";
import { atomic, type Db } from "../db/database.ts";
import type { EventBus } from "../events/bus.ts";
import { Problem } from "../http/errors.ts";
import { users, type UserRow } from "./tables.ts";

export function toUser({ passwordHash, secondStep, ...user }: UserRow): User {
  return {
    ...user,
    password: passwordHash !== null,
    secondStep: secondStep !== null,
  };
}

/** All accounts. Who may change them is up to the routes. */
export class Users {
  private readonly db: Db;
  private readonly events: EventBus;

  constructor(db: Db, events: EventBus) {
    this.db = db;
    this.events = events;
  }

  /** By name. */
  list(): User[] {
    return this.db
      .select()
      .from(users)
      .orderBy(asc(users.username))
      .all()
      .map(toUser);
  }

  isEmpty(): boolean {
    return this.countWhere() === 0;
  }

  private countWhere(where?: SQL): number {
    const row = this.db.select({ n: count() }).from(users).where(where).get();
    return row?.n ?? 0;
  }

  find(id: string): UserRow | undefined {
    return this.db.select().from(users).where(eq(users.id, id)).get();
  }

  findByName(username: string): UserRow | undefined {
    return this.db
      .select()
      .from(users)
      .where(eq(users.username, username))
      .get();
  }

  hasEmail(email: string): boolean {
    return this.countWhere(eq(users.email, email)) > 0;
  }

  get(id: string): UserRow {
    const user = this.find(id);
    if (!user) throw new Problem("not_found", "There is no such account");
    return user;
  }

  create(input: {
    username: string;
    email: string | null;
    role: Role;
    passwordHash: string | null;
  }): User {
    const user = atomic(this.db, () => {
      this.assertFree(input);
      return this.db
        .insert(users)
        .values({
          ...input,
          id: newId("u"),
          disabled: false,
          createdAt: new Date().toISOString(),
        })
        .returning()
        .get();
    });
    return this.publish(user);
  }

  change(id: string, change: UserChange): User {
    const user = atomic(this.db, () => {
      const before = this.get(id);
      this.assertFree(change, id);
      const after = { ...before, ...change };
      if (after.role !== "admin" || after.disabled) this.assertNotLast(before);
      return this.db
        .update(users)
        .set({ ...change, id })
        .where(eq(users.id, id))
        .returning()
        .get();
    });
    return this.publish(user);
  }

  setPassword(id: string, passwordHash: string): void {
    this.db.update(users).set({ passwordHash }).where(eq(users.id, id)).run();
  }

  /** Sealed, or null to turn it off. */
  setSecondStep(id: string, secondStep: string | null): User {
    const user = this.db
      .update(users)
      .set({ secondStep })
      .where(eq(users.id, id))
      .returning()
      .get();
    return this.publish(user);
  }

  signedIn(id: string): User {
    const now = new Date().toISOString();
    const user = this.db
      .update(users)
      .set({ lastSignInAt: now, lastSeenAt: now })
      .where(eq(users.id, id))
      .returning()
      .get();
    return this.publish(user);
  }

  /** Before anything that belongs to the account is touched. */
  assertRemovable(id: string): void {
    this.assertNotLast(this.get(id));
  }

  remove(id: string): void {
    atomic(this.db, () => {
      this.assertNotLast(this.get(id));
      this.db.delete(users).where(eq(users.id, id)).run();
    });
    this.events.publish("user.deleted", { id }, (caller) =>
      can(caller, "admin"),
    );
  }

  private assertFree(
    { username, email }: { username?: string; email?: string | null },
    except = "",
  ): void {
    const taken = (same: SQL) =>
      this.countWhere(and(same, ne(users.id, except))) > 0;
    if (username !== undefined && taken(eq(users.username, username))) {
      throw new Problem("conflict", "This username is taken");
    }
    if (email != null && taken(eq(users.email, email))) {
      throw new Problem("conflict", "Another account has this email");
    }
  }

  /** Without an admin nobody could make one again. */
  private assertNotLast({ id, role, disabled }: UserRow): void {
    if (role !== "admin" || disabled) return;
    const others = and(
      eq(users.role, "admin"),
      eq(users.disabled, false),
      ne(users.id, id),
    );
    if (this.countWhere(others) === 0) {
      throw new Problem("conflict", "This is the only admin");
    }
  }

  private publish(row: UserRow): User {
    const user = toUser(row);
    this.events.publish(
      "user.changed",
      user,
      (caller) =>
        can(caller, "admin") ||
        (caller.kind === "user" && caller.id === user.id),
    );
    return user;
  }
}
