import { and, asc, count, desc, eq, isNull, lte, type SQL } from "drizzle-orm";
import type { KeptFile } from "../../types/tests.ts";
import {
  partOf,
  type NewShare,
  type Share,
  type Shared,
  type SharedMachine,
  type SharePart,
  type ShareRules,
  type ShareTerms,
} from "../../types/share.ts";
import type { Apps } from "../apps/apps.ts";
import type { GuestCaller, UserCaller } from "../auth/caller.ts";
import { limitsFor } from "../auth/limits.ts";
import { verifyPassword } from "../auth/passwords.ts";
import { can, type Caller } from "../auth/permissions.ts";
import type { Sessions } from "../auth/sessions.ts";
import { DAY_MS } from "../auth/sessions.ts";
import { Waits } from "../auth/waits.ts";
import { hashToken, newId, newToken } from "../crypto/tokens.ts";
import { atomic, type Db } from "../db/database.ts";
import type { Systems } from "../hosts/systems.ts";
import { networkOf, type Client } from "../http/addresses.ts";
import { Problem } from "../http/errors.ts";
import type { Records } from "../machines/records.ts";
import {
  machines as machineTable,
  type MachineRow,
  type TestRow,
} from "../machines/tables.ts";
import type { Tests } from "../machines/tests.ts";
import type { Artifacts } from "../results/artifacts.ts";
import type { Settings } from "../settings/settings.ts";
import type { Users } from "../users/users.ts";
import {
  shareGuests,
  shares,
  shareStarts,
  type GuestRow,
  type ShareRow,
} from "./tables.ts";

const HOUR_MS = 60 * 60_000;
/** How exact "last used" is. Not every request should write. */
const SEEN_MS = 60_000;
/** More browsers than this push out those not seen for the longest time. */
const MAX_GUESTS = 1000;

type Fresh = Extract<ShareTerms, { kind: "fresh" }>;

interface Parts {
  db: Db;
  settings: Settings;
  users: Users;
  sessions: Sessions;
  apps: Apps;
  systems: Systems;
  records: Records;
  tests: Tests;
  artifacts: Artifacts;
  /** Called when a link may be over. */
  ended: () => void;
}

const ended = () => new Problem("link_not_valid", "This link has ended");

/**
 * Links that share a machine, a test, a result or a build. What a link gives is
 * worked out anew each time from what the person who made it may do right now.
 */
export class Shares {
  private readonly parts: Parts;
  /** Wrong passwords, by link and network. */
  private readonly guesses = new Waits({
    free: 5,
    firstMs: 1000,
    maxMs: 15 * 60_000,
  });
  /** And by link alone. Anyone can cause this one, so it stays short. */
  private readonly allGuesses = new Waits({
    free: 50,
    firstMs: 1000,
    maxMs: 30_000,
  });

  constructor(parts: Parts) {
    this.parts = parts;
  }

  // For the person who shares.

  /** What the settings allow, so nobody picks what is refused later. */
  rules(by: UserCaller): ShareRules {
    const { settings } = this.parts;
    const outside = limitsFor(by.role, settings).shareOutside;
    return {
      guests: outside && settings.get("sharing.guests"),
      freshForAnyone: outside && this.anyoneMayStart(),
      maxDays: settings.get("sharing.maxDays"),
    };
  }

  /** Makes a link. The token in it is shown this once. */
  create(input: NewShare, by: UserCaller, passwordHash: string | null) {
    const { db, settings, systems, apps } = this.parts;
    const { hours, password: _, ...terms } = input;
    const longest = settings.get("sharing.maxDays") * 24;
    if (hours !== undefined && hours > longest) {
      throw new Problem(
        "bad_request",
        `A link can work for ${longest / 24} days at most`,
      );
    }
    let name: string;
    if (terms.kind === "fresh") {
      if (terms.anyone && !this.anyoneMayStart()) {
        throw new Problem(
          "forbidden",
          "An admin has to allow links that open machines for anyone",
        );
      }
      if (terms.anyone && !limitsFor(by.role, settings).shareOutside) {
        throw new Problem(
          "forbidden",
          "Only admins can share with people who have no account here",
        );
      }
      const { app, build } = apps.getBuild(terms.build, by, "see");
      for (const system of terms.systems) systems.get(system);
      if (terms.systems.length > terms.atOnce) {
        throw new Problem(
          "bad_request",
          "This opens more machines than may be open at once",
        );
      }
      name = [app.name, build.version].filter(Boolean).join(" ");
    } else {
      name = this.assertMayShare(terms, by);
    }
    const token = newToken();
    const now = Date.now();
    const lasts = hours ?? Math.min(terms.kind === "live" ? 24 : 168, longest);
    const row = db
      .insert(shares)
      .values({
        id: newId("sh"),
        tokenHash: hashToken(token),
        name,
        terms,
        byId: by.id,
        testId: terms.kind === "fresh" ? null : terms.test,
        machineId: terms.kind === "fresh" ? null : (terms.machine ?? null),
        buildId: terms.kind === "fresh" ? terms.build : null,
        passwordHash,
        createdAt: new Date(now).toISOString(),
        expiresAt: new Date(now + lasts * HOUR_MS).toISOString(),
      })
      .returning()
      .get();
    // After the #, so the token is never in the log of a proxy.
    const base = settings.get("server.publicUrl") ?? "";
    return { share: this.view(row), link: `${base}/s#${token}` };
  }

  /** Gives the name of what is shared. */
  private assertMayShare(
    terms: Exclude<ShareTerms, Fresh>,
    by: UserCaller,
  ): string {
    const { tests, records } = this.parts;
    const test = tests.get(terms.test, by, "see");
    if (!can(by, "share", test)) {
      throw new Problem("forbidden", "You may not share this");
    }
    if (terms.kind === "live" && terms.control && !can(by, "change", test)) {
      throw new Problem(
        "forbidden",
        "This test belongs to someone else, so others can only watch",
      );
    }
    const machine =
      terms.machine === undefined ? null : records.find(terms.machine);
    if (machine === undefined || (machine && machine.testId !== test.id)) {
      throw new Problem("not_found", "There is no such machine");
    }
    if (terms.kind === "live" && (machine ?? test).endedAt !== null) {
      throw new Problem("conflict", "This is closed. Share the result instead");
    }
    return machine ? `${test.name} | ${machine.system.name}` : test.name;
  }

  /** The links of this caller, or of everyone for an admin. Newest first. */
  list(
    caller: UserCaller,
    {
      test,
      build,
      by,
      all,
    }: { test?: string; build?: string; by?: string; all?: boolean },
  ): Share[] {
    const only: SQL[] = [];
    const everyone = can(caller, "admin") && (all || by !== undefined);
    if (!everyone) only.push(eq(shares.byId, caller.id));
    if (by !== undefined) only.push(eq(shares.byId, by));
    if (test !== undefined) only.push(eq(shares.testId, test));
    if (build !== undefined) only.push(eq(shares.buildId, build));
    return this.parts.db
      .select()
      .from(shares)
      .where(and(...only))
      .orderBy(desc(shares.createdAt), desc(shares.id))
      .all()
      .filter((row) => this.endOf(row) > Date.now())
      .map((row) => this.view(row));
  }

  /** Ends a link, and closes what it opened. */
  revoke(id: string, caller: UserCaller): Share {
    const { db, records, tests } = this.parts;
    const row = this.find(id);
    if (!row || (row.byId !== caller.id && !can(caller, "admin"))) {
      throw new Problem("not_found", "There is no such link");
    }
    const share = this.view(row);
    const started = this.startsOf(eq(shareStarts.shareId, id));
    db.delete(shares).where(eq(shares.id, id)).run();
    this.parts.ended();
    for (const { testId } of started) {
      const test = testId === null ? undefined : records.findTest(testId);
      if (test && test.endedAt === null) tests.close(test, caller.id);
    }
    return share;
  }

  private view(row: ShareRow): Share {
    const { db, records } = this.parts;
    const guests = db
      .select({ n: count() })
      .from(shareGuests)
      .where(eq(shareGuests.shareId, row.id))
      .get();
    return {
      id: row.id,
      name: row.name,
      terms: row.terms,
      by: records.person(row.byId),
      works: this.works(row),
      password: row.passwordHash !== null,
      createdAt: row.createdAt,
      expiresAt: new Date(this.endOf(row)).toISOString(),
      lastUsedAt: row.lastUsedAt,
      guests: guests?.n ?? 0,
      starts: this.startsOf(eq(shareStarts.shareId, row.id)).length,
    };
  }

  /** Deletes what is over. */
  clean(): void {
    this.parts.db
      .delete(shares)
      .where(lte(shares.expiresAt, new Date().toISOString()))
      .run();
  }

  // What still counts.

  private find(id: string): ShareRow | undefined {
    return this.parts.db.select().from(shares).where(eq(shares.id, id)).get();
  }

  private anyoneMayStart(): boolean {
    const { settings } = this.parts;
    return (
      settings.get("sharing.guests") && settings.get("sharing.freshForAnyone")
    );
  }

  /** A shorter limit also counts for links that are there already. */
  private endOf({ createdAt, expiresAt }: ShareRow): number {
    const longest = this.parts.settings.get("sharing.maxDays") * DAY_MS;
    return Math.min(Date.parse(expiresAt), Date.parse(createdAt) + longest);
  }

  /** The person who made a link with the rights they have now. */
  private maker({ byId }: ShareRow): UserCaller | null {
    const user = this.parts.users.find(byId);
    if (!user || user.disabled) return null;
    const { id, username: name, role } = user;
    return { kind: "user", id, name, role, via: { type: "dev" } };
  }

  /**
   * Whether a link still gives anything. It never gives more than the person
   * who made it has, so it ends when they lose the right to it.
   */
  private works(row: ShareRow): boolean {
    const { apps, records } = this.parts;
    const { terms } = row;
    const maker = this.maker(row);
    if (!maker || this.endOf(row) <= Date.now()) return false;
    if (terms.kind === "fresh") {
      const build = apps.findBuild(terms.build);
      const app = build && apps.find(build.appId);
      return app !== undefined && can(maker, "share", app);
    }
    const test = records.findTest(terms.test);
    if (!test || !can(maker, "share", test)) return false;
    if (terms.kind === "result") return true;
    if (terms.control && !can(maker, "change", test)) return false;
    return terms.after !== null || !this.isOver(row, test);
  }

  /** Nothing of a live link is open any more. */
  private isOver({ machineId }: ShareRow, test: TestRow): boolean {
    if (machineId === null) return test.endedAt !== null;
    return this.parts.records.find(machineId)?.endedAt !== null;
  }

  /** Whether somebody without an account may use a link. */
  private isForAnyone(row: ShareRow): boolean {
    const { terms } = row;
    const maker = this.maker(row);
    if (!maker) return false;
    if (!limitsFor(maker.role, this.parts.settings).shareOutside) return false;
    if (terms.kind === "fresh") return terms.anyone && this.anyoneMayStart();
    return this.parts.settings.get("sharing.guests");
  }

  // For the browser that opens a link.

  /**
   * Trades the token of a link for a session that only counts for this link.
   * Whatever is wrong with a link, the answer does not say what it was for.
   */
  async open(
    token: string,
    password: string | undefined,
    caller: Caller,
    client: Client,
  ): Promise<{ row: ShareRow; token: string; expiresAt: string }> {
    const { db } = this.parts;
    const load = () => {
      const row = db
        .select()
        .from(shares)
        .where(eq(shares.tokenHash, hashToken(token)))
        .get();
      if (!row || !this.works(row)) throw ended();
      return row;
    };
    let row = load();
    const user = caller.kind === "user" ? caller : null;
    if (!user && !this.isForAnyone(row)) {
      throw new Problem("sign_in_needed", "Sign in to open this link");
    }
    if (row.passwordHash !== null) {
      await this.assertPassword(row, password, client);
      // It may have ended while the password was checked.
      row = load();
    }
    const secret = newToken();
    const now = new Date().toISOString();
    atomic(db, () => {
      this.makeRoom(row.id);
      db.insert(shareGuests)
        .values({
          id: newId("g"),
          shareId: row.id,
          tokenHash: hashToken(secret),
          name: user?.name ?? "Guest",
          userId: user?.id ?? null,
          sessionId: user?.via.type === "session" ? user.via.id : null,
          createdAt: now,
          lastSeenAt: now,
        })
        .run();
      db.update(shares)
        .set({ lastUsedAt: now })
        .where(eq(shares.id, row.id))
        .run();
    });
    const expiresAt = new Date(this.endOf(row)).toISOString();
    return { row, token: secret, expiresAt };
  }

  private async assertPassword(
    { id, passwordHash }: ShareRow,
    password: string | undefined,
    client: Client,
  ) {
    if (password === undefined) {
      throw new Problem("password_needed", "This link needs a password");
    }
    const one = `${id} ${networkOf(client.address)}`;
    this.guesses.take(one);
    this.allGuesses.take(id);
    if (!(await verifyPassword(password, passwordHash))) {
      throw new Problem("wrong_password", "The password is wrong");
    }
    this.guesses.clear(one);
    this.allGuesses.giveBack(id);
  }

  private makeRoom(shareId: string) {
    const { db } = this.parts;
    const old = db
      .select({ id: shareGuests.id })
      .from(shareGuests)
      .where(eq(shareGuests.shareId, shareId))
      .orderBy(desc(shareGuests.lastSeenAt))
      .all()
      .slice(MAX_GUESTS - 1);
    for (const { id } of old) {
      db.delete(shareGuests).where(eq(shareGuests.id, id)).run();
    }
  }

  /** The guest with this cookie, when the link still counts for them. */
  useGuest(shareId: string, token: string): GuestCaller | null {
    const { db } = this.parts;
    const guest = db
      .select()
      .from(shareGuests)
      .where(
        and(
          eq(shareGuests.shareId, shareId),
          eq(shareGuests.tokenHash, hashToken(token)),
        ),
      )
      .get();
    if (!guest || !this.isWelcome(guest)) return null;
    if (Date.now() - Date.parse(guest.lastSeenAt) > SEEN_MS) {
      const now = new Date().toISOString();
      db.update(shareGuests)
        .set({ lastSeenAt: now })
        .where(eq(shareGuests.id, guest.id))
        .run();
      db.update(shares)
        .set({ lastUsedAt: now })
        .where(eq(shares.id, shareId))
        .run();
    }
    return {
      kind: "guest",
      id: guest.id,
      share: shareId,
      name: guest.name,
      known: guest.userId !== null,
    };
  }

  /** Whether an open stream of a guest may go on. */
  guestCounts(caller: GuestCaller): boolean {
    const guest = this.findGuest(caller);
    return guest !== undefined && this.isWelcome(guest);
  }

  private findGuest({ id }: GuestCaller): GuestRow | undefined {
    return this.parts.db
      .select()
      .from(shareGuests)
      .where(eq(shareGuests.id, id))
      .get();
  }

  private isWelcome({ shareId, userId, sessionId }: GuestRow): boolean {
    const { users, sessions } = this.parts;
    const share = this.find(shareId);
    if (!share || !this.works(share)) return false;
    if (userId === null) return this.isForAnyone(share);
    if (sessionId !== null && !sessions.userOf(sessionId)) return false;
    return users.find(userId)?.disabled === false;
  }

  private get(guest: GuestCaller): ShareRow {
    const row = this.find(guest.share);
    if (!row || !this.guestCounts(guest)) throw ended();
    return row;
  }

  /** The test a guest sees: the shared one, or the one they opened last. */
  private testFor(row: ShareRow, guest: GuestCaller): TestRow | undefined {
    const { records } = this.parts;
    const id =
      row.testId ??
      this.startsOf(eq(shareStarts.guestId, guest.id)).at(-1)?.testId;
    return id == null ? undefined : records.findTest(id);
  }

  /** What a guest may do with the screen of a machine. */
  rightsOf(guest: GuestCaller, machineId: string) {
    const nothing = { watch: false, control: false };
    const row = this.find(guest.share);
    const machine = this.parts.records.find(machineId);
    if (!row || !machine || !this.guestCounts(guest)) return nothing;
    const { terms } = row;
    if (terms.kind === "result") return nothing;
    if (terms.kind === "fresh") {
      const own = this.testFor(row, guest)?.id === machine.testId;
      return { watch: own, control: own };
    }
    const shared =
      machine.testId === row.testId &&
      (row.machineId === null || row.machineId === machine.id);
    return { watch: shared, control: shared && terms.control };
  }

  /** A name for others to see. Someone with an account keeps theirs. */
  rename(guest: GuestCaller, name: string): GuestCaller {
    if (guest.known) {
      throw new Problem("conflict", "You are signed in, so you have a name");
    }
    this.parts.db
      .update(shareGuests)
      .set({ name })
      .where(eq(shareGuests.id, guest.id))
      .run();
    return { ...guest, name };
  }

  /** Everything the page of a guest shows. */
  viewFor(guest: GuestCaller): Shared {
    const { records, tests } = this.parts;
    const row = this.get(guest);
    const { terms } = row;
    const test = this.testFor(row, guest);
    return {
      id: row.id,
      kind: terms.kind,
      name: row.name,
      by: records.person(row.byId)?.name ?? "",
      expiresAt: new Date(this.endOf(row)).toISOString(),
      control:
        terms.kind === "fresh" || (terms.kind === "live" && terms.control),
      shows: this.partsOf(terms),
      // An open stream still has the name from when it began.
      you: {
        name: this.findGuest(guest)?.name ?? guest.name,
        guest: !guest.known,
      },
      test: test
        ? {
            ...tests.view(test),
            machines: this.machinesOf(row, test).map((machine) =>
              this.machineView(guest, machine),
            ),
          }
        : null,
      files: test ? this.filesOf(row, test) : [],
      offer: terms.kind === "fresh" ? this.offerOf(terms, row) : null,
    };
  }

  private partsOf(terms: ShareTerms): SharePart[] {
    if (terms.kind === "result") return terms.shows;
    return terms.kind === "live" ? (terms.after ?? []) : [];
  }

  private machinesOf({ machineId }: ShareRow, test: TestRow): MachineRow[] {
    return this.parts.records
      .ofTest(test.id)
      .filter(({ id }) => machineId === null || machineId === id);
  }

  private machineView(guest: GuestCaller, row: MachineRow): SharedMachine {
    const machine = this.parts.records.view(row);
    const { control } = this.rightsOf(guest, row.id);
    const { terms } = this.get(guest);
    // They are lines of the log, which this link may not show.
    const readable =
      this.partsOf(terms).includes("logs") &&
      (terms.kind === "result" || row.endedAt !== null);
    if (!readable) {
      const { state, failure } = machine;
      if ("details" in state) machine.state = { ...state, details: undefined };
      if (failure) machine.failure = { ...failure, details: undefined };
    }
    return { ...machine, mayControl: control };
  }

  /**
   * The machine whose sites the link shows. Like its files, those of a live
   * one show once it is closed.
   */
  sitesOf(guest: GuestCaller, machineId: string): MachineRow {
    const row = this.get(guest);
    const test = this.testFor(row, guest);
    const found =
      test && this.partsOf(row.terms).includes("sites")
        ? this.machinesOf(row, test).find(
            ({ id, endedAt }) =>
              id === machineId &&
              (row.terms.kind === "result" || endedAt !== null),
          )
        : undefined;
    if (!found) throw new Problem("not_found", "There is no such machine");
    return found;
  }

  /** The kept files a link shows. A live one shows them once it is closed. */
  private filesOf(row: ShareRow, test: TestRow): KeptFile[] {
    const shows = new Set(this.partsOf(row.terms));
    if (shows.size === 0) return [];
    const shown = new Set(
      this.machinesOf(row, test)
        .filter(
          ({ endedAt }) => row.terms.kind === "result" || endedAt !== null,
        )
        .map(({ id }) => id),
    );
    const all = this.parts.artifacts.ofTest(test.id);
    // The copy may hide something that the original still shows.
    const edited = new Set(all.map(({ copyOf }) => copyOf));
    return all.filter(
      ({ id, kind, machine, state }) =>
        shows.has(partOf[kind]) &&
        shown.has(machine) &&
        !edited.has(id) &&
        (state === "complete" || state === "incomplete"),
    );
  }

  /** Throws unless the link of this guest shows this file. */
  assertShows(guest: GuestCaller, artifactId: string): void {
    const row = this.get(guest);
    const test = this.testFor(row, guest);
    const files = test ? this.filesOf(row, test) : [];
    if (!files.some(({ id }) => id === artifactId)) {
      throw new Problem("not_found", "There is no such file");
    }
  }

  // Links that open new machines.

  private offerOf(
    { build: buildId, systems: ids, network, minutes }: Fresh,
    row: ShareRow,
  ) {
    const { apps, systems } = this.parts;
    const build = apps.findBuild(buildId);
    const app = build && apps.find(build.appId);
    if (!app) throw ended();
    return {
      app: app.name,
      version: build.version,
      systems: systems.list().filter(({ id }) => ids.includes(id)),
      network,
      minutes: Math.min(minutes, this.longestMinutes(this.maker(row))),
    };
  }

  private longestMinutes(maker: UserCaller | null): number {
    return limitsFor(maker?.role ?? "viewer", this.parts.settings).maxMinutes;
  }

  private startsOf(where: SQL) {
    return this.parts.db
      .select()
      .from(shareStarts)
      .where(where)
      .orderBy(asc(shareStarts.at), asc(shareStarts.id))
      .all();
  }

  /** Opens new machines for a guest, within the limits of the link. */
  start(
    guest: GuestCaller,
    wanted: string[] | undefined,
    { address }: Client,
  ): TestRow {
    const { db, records, tests } = this.parts;
    const row = this.get(guest);
    const { terms } = row;
    const maker = this.maker(row);
    if (terms.kind !== "fresh" || !maker) {
      throw new Problem("not_supported", "This link opens no new machines");
    }
    const systems = [...new Set(wanted ?? terms.systems)];
    if (!systems.every((system) => terms.systems.includes(system))) {
      throw new Problem("bad_request", "This link does not open that system");
    }
    // Nothing from here on waits, so two at once can't both get the last place.
    const before = this.testFor(row, guest);
    if (before && before.endedAt === null) {
      throw new Problem("conflict", "Your machines are still open");
    }
    const network = networkOf(address);
    const starts = this.startsOf(eq(shareStarts.shareId, row.id));
    const here = starts.filter((start) => start.network === network);
    if (
      starts.length >= terms.starts ||
      here.length >= terms.startsPerAddress
    ) {
      throw new Problem(
        "link_used_up",
        "This link can't open more machines. Ask for a new one",
      );
    }
    const open = db
      .select({ n: count() })
      .from(machineTable)
      .innerJoin(shareStarts, eq(shareStarts.testId, machineTable.testId))
      .where(and(eq(shareStarts.shareId, row.id), isNull(machineTable.endedAt)))
      .get();
    if ((open?.n ?? 0) + systems.length > terms.atOnce) {
      throw new Problem(
        "no_room",
        "Too many machines of this link are open. Try again later",
      );
    }
    const { id } = tests.create(
      {
        name: row.name.slice(0, 100),
        build: terms.build,
        systems: systems.map((system) => ({ system })),
        network: { mode: terms.network },
        // Whoever opens a link does not expect to be filmed.
        record: false,
        lifetimeSeconds:
          Math.min(terms.minutes, this.longestMinutes(maker)) * 60,
        private: true,
        timeZone: "UTC",
        locale: "en-US",
      },
      maker,
    );
    db.insert(shareStarts)
      .values({
        id: newId("st"),
        shareId: row.id,
        guestId: guest.id,
        testId: id,
        network,
        at: new Date().toISOString(),
      })
      .run();
    const test = records.findTest(id);
    if (!test) throw new Error("the new test is not there");
    return test;
  }

  /** Closes the machines a guest opened. */
  close(guest: GuestCaller): TestRow {
    const row = this.get(guest);
    const test = row.terms.kind === "fresh" && this.testFor(row, guest);
    if (!test) throw new Problem("not_found", "You have no machines open");
    this.parts.tests.close(test, null);
    return test;
  }
}
