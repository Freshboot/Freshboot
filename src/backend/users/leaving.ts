import { count, eq } from "drizzle-orm";
import { apps as appTable } from "../apps/tables.ts";
import type { Caller } from "../auth/permissions.ts";
import { Problem } from "../http/errors.ts";
import { tests as testTable } from "../machines/tables.ts";
import type { Services } from "../services.ts";

/** What somebody has that can stay when the account goes. */
export function thingsOf({ db }: Services, userId: string) {
  const number = (table: typeof appTable | typeof testTable) =>
    db.select({ n: count() }).from(table).where(eq(table.ownerId, userId)).get()
      ?.n ?? 0;
  return { apps: number(appTable), tests: number(testTable) };
}

/**
 * Settles what becomes of the apps and tests of an account before it is
 * deleted. What is kept has no owner after that, so only admins can change it.
 */
export function settleThings(
  { apps, artifacts, builds, db, records, tests, users }: Services,
  userId: string,
  { things, to }: { things: "keep" | "give" | "delete"; to?: string },
  by: Extract<Caller, { kind: "user" }>,
): void {
  const theirApps = db
    .select()
    .from(appTable)
    .where(eq(appTable.ownerId, userId))
    .all();
  const theirTests = db
    .select()
    .from(testTable)
    .where(eq(testTable.ownerId, userId))
    .all();
  if (things === "give") {
    const heir = to === undefined ? undefined : users.find(to);
    if (!heir || heir.id === userId || heir.disabled) {
      throw new Problem("bad_request", "Pick another account to give it to");
    }
    if (heir.role === "viewer") {
      throw new Problem("bad_request", "Viewers can't have apps or tests");
    }
    for (const app of theirApps) apps.give(app, heir.id);
    for (const test of theirTests) tests.give(test, heir.id);
    return;
  }
  for (const test of theirTests) {
    if (things === "delete") {
      tests.remove(test, by.id);
      artifacts.removeOf(test.id);
    } else if (records.findTest(test.id)?.endedAt === null) {
      // Nobody is left who would use them.
      tests.close(test, by.id);
    }
  }
  if (things === "keep") return;
  for (const app of theirApps) {
    for (const { id } of apps.builds(app, { limit: 200 }).items)
      builds.fetching.cancel(id);
    apps.remove(app);
  }
}
