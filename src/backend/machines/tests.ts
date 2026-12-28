import { createHash } from "node:crypto";
import {
  and,
  count,
  desc,
  eq,
  isNotNull,
  isNull,
  lt,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import type { MachineSize } from "../../types/systems.ts";
import type { SQLiteColumn } from "drizzle-orm/sqlite-core";
import type { z } from "zod";
import type { PageQuery } from "../../types/api.ts";
import type { InstallMode } from "../../types/host-protocol.ts";
import type {
  Machine,
  NewTest,
  Test,
  TestChange,
  TestedApp,
  TestSetup,
  TestState,
  TestSystem,
  Verdict,
} from "../../types/tests.ts";
import { MAX_MACHINES } from "../../types/tests.ts";
import type { Apps } from "../apps/apps.ts";
import type { Builds } from "../apps/builds.ts";
import type { AppRow, BuildFileRow, BuildRow } from "../apps/tables.ts";
import type { UserCaller } from "../auth/caller.ts";
import { can, type Caller } from "../auth/permissions.ts";
import { newId } from "../crypto/tokens.ts";
import { atomic } from "../db/database.ts";
import type { EventBus } from "../events/bus.ts";
import type { HostRegistry } from "../hosts/registry.ts";
import type { Systems } from "../hosts/systems.ts";
import { Problem } from "../http/errors.ts";
import type { Settings } from "../settings/settings.ts";
import type { Machines } from "./machines.ts";
import type { Queue } from "./queue.ts";
import type { Records } from "./records.ts";
import {
  machines as machineTable,
  tests,
  type MachineRow,
  type TestRow,
} from "./tables.ts";
import { limitsFor } from "../auth/limits.ts";

const DAY_MS = 24 * 60 * 60_000;
/** Machines of one person that are open or wait. */
const MAX_OPEN = 300;

interface Parts {
  hosts: HostRegistry;
  apps: Apps;
  builds: Builds;
  records: Records;
  machines: Machines;
  queue: Queue;
  systems: Systems;
  settings: Settings;
  events: EventBus;
}

type TestNews = Omit<Test, "machines">;

/** What the machines of a test with a build get. */
interface TestBuild {
  app: AppRow;
  build: BuildRow;
  files: BuildFileRow[];
}

function testedApp(
  { app, build, files }: TestBuild,
  fileId: string | null,
): TestedApp {
  const file = files.find(({ id }) => id === fileId);
  return {
    id: app.id,
    name: app.name,
    version: file?.version ?? build.version,
    build: build.number,
    file: file?.name ?? null,
    sha256: file?.sha256 ?? null,
    size: file?.size ?? null,
    url: build.url,
  };
}

interface ListQuery extends z.output<typeof PageQuery> {
  owner?: string | undefined;
  open?: boolean | undefined;
  /** Part of the name of the test or of its app. */
  q?: string | undefined;
  /** The id of an app. */
  app?: string | undefined;
  system?: string | undefined;
  /** What a person said about the test or one of its machines. */
  mark?: Verdict | undefined;
}

/** Tests with a machine that fits. */
const withMachine = (condition: SQL) =>
  sql`exists (select 1 from ${machineTable} where ${machineTable.testId} = ${tests.id} and ${condition})`;

const verdictOf = (column: SQLiteColumn) =>
  sql`coalesce(json_extract(${column}, '$.verdict'), 'unchecked')`;

/** A test or one of its machines has the mark, or for unchecked none has one. */
function marked(verdict: Verdict): SQL {
  const given = (value: SQL) =>
    sql`(${verdictOf(tests.mark)} ${value} or ${withMachine(sql`${verdictOf(machineTable.mark)} ${value}`)})`;
  return verdict === "unchecked"
    ? sql`not ${given(sql`in ('works', 'problem')`)}`
    : given(sql`= ${verdict}`);
}

function named(text: string): SQL {
  const part = `%${text.replaceAll(/[\\%_]/g, "\\$&")}%`;
  const app = sql`json_extract(${machineTable.about}, '$.app.name') like ${part} escape '\\'`;
  return sql`(${tests.name} like ${part} escape '\\' or ${withMachine(app)})`;
}

/** Tests: groups of machines that were opened together. */
const fits = ({ memoryMb }: MachineSize, most: number | null) =>
  most === null || memoryMb <= most;

export class Tests {
  private readonly parts: Parts;
  /** What was said last about tests with open machines, as JSON. */
  private readonly told = new Map<string, string>();

  constructor(parts: Parts) {
    this.parts = parts;
    parts.records.news.on("changed", ({ testId }) => this.follow(testId));
  }

  /**
   * A test this caller may see, or change. One they can't see is not there for
   * them.
   */
  get(id: string, caller: Caller, action: "see" | "change"): TestRow {
    const row = this.parts.records.findTest(id);
    if (!row || !can(caller, "see", row)) {
      throw new Problem("not_found", "There is no such test");
    }
    if (!can(caller, action, row)) {
      throw new Problem("forbidden", "This test belongs to someone else");
    }
    return row;
  }

  view(row: TestRow): Test {
    const { records } = this.parts;
    const machines = records.ofTest(row.id);
    return {
      ...this.news(row, machines),
      machines: machines.map((machine) => records.view(machine)),
    };
  }

  private news(row: TestRow, machines: MachineRow[]): TestNews {
    const { records } = this.parts;
    return {
      id: row.id,
      name: row.name,
      owner: records.person(row.ownerId),
      private: row.private,
      state: this.stateOf(machines),
      setup: row.setup,
      createdAt: row.createdAt,
      endedAt: row.endedAt,
      ownerName: records.person(row.ownerId)?.name ?? row.ownerName,
      pinned: row.pinned,
      keptUntil: this.keptUntil(row),
      mark: records.mark(row.mark),
    };
  }

  /** When a test is removed. */
  keptUntil({ endedAt, pinned }: TestRow): string | null {
    if (endedAt === null || pinned) return null;
    const days = this.parts.settings.get("results.keepDays");
    return new Date(Date.parse(endedAt) + days * DAY_MS).toISOString();
  }

  private stateOf(machines: MachineRow[]): TestState {
    const { records } = this.parts;
    const open = machines
      .filter((machine) => machine.endedAt === null)
      .map((machine) => records.view(machine));
    if (open.length === 0) return "finished";
    const states = open.map(({ state }) => state.state);
    if (open.some(({ lost }) => lost) || states.includes("failed")) {
      return "problem";
    }
    if (open.every(({ host }) => host === null)) return "queued";
    const early = states.every(
      (state) => state === "queued" || state === "starting",
    );
    return early ? "opening" : "running";
  }

  /** Tells people about a test when it is not as it was. */
  private follow(id: string) {
    const { records, events } = this.parts;
    let row = records.findTest(id);
    if (!row) return;
    const machines = records.ofTest(id);
    const over = machines.every(({ endedAt }) => endedAt !== null);
    if (over !== (row.endedAt !== null)) {
      const last = machines.map(({ endedAt }) => endedAt ?? "").sort();
      row = this.write(row, { endedAt: over ? (last.at(-1) ?? null) : null });
    }
    const news = this.news(row, machines);
    const text = JSON.stringify(news);
    if (this.told.get(id) === text) return;
    if (over) this.told.delete(id);
    else this.told.set(id, text);
    events.publish("test.changed", news, records.audience(id));
  }

  private write(row: TestRow, change: Partial<TestRow>): TestRow {
    return this.parts.records.db
      .update(tests)
      .set(change)
      .where(eq(tests.id, row.id))
      .returning()
      .get();
  }

  /** Newest first, only what the caller may see. */
  list(caller: UserCaller, query: ListQuery) {
    const { limit, cursor, owner, open, q, app, system, mark } = query;
    const [at = "", id = ""] = cursor?.split("/") ?? [];
    const rows = this.parts.records.db
      .select()
      .from(tests)
      .where(
        and(
          can(caller, "admin")
            ? undefined
            : or(eq(tests.private, false), eq(tests.ownerId, caller.id)),
          owner === undefined
            ? undefined
            : eq(tests.ownerId, owner === "me" ? caller.id : owner),
          open ? isNull(tests.endedAt) : undefined,
          open === false ? isNotNull(tests.endedAt) : undefined,
          q ? named(q) : undefined,
          app === undefined ? undefined : eq(tests.appId, app),
          system === undefined
            ? undefined
            : withMachine(sql`${machineTable.systemId} = ${system}`),
          mark === undefined ? undefined : marked(mark),
          cursor
            ? or(
                lt(tests.createdAt, at),
                and(eq(tests.createdAt, at), lt(tests.id, id)),
              )
            : undefined,
        ),
      )
      .orderBy(desc(tests.createdAt), desc(tests.id))
      .limit(limit + 1)
      .all();
    const items = rows.slice(0, limit);
    const last = items.at(-1);
    return {
      items: items.map((row) => this.view(row)),
      next: rows.length > limit && last ? `${last.createdAt}/${last.id}` : null,
    };
  }

  /** Whether a new test records, when it asks for it or says nothing. */
  private records(asked: boolean | undefined): boolean {
    const allowed = this.parts.settings.get("results.record");
    if (asked && !allowed) {
      throw new Problem("forbidden", "Recording is turned off on this server");
    }
    return asked ?? allowed;
  }

  /**
   * Like `create`, but the same key of the same person opens only one test.
   * Asking again gives that test, so a script can repeat a lost request.
   */
  createOnce(
    input: NewTest,
    owner: UserCaller,
    key: string | undefined,
  ): { test: Test; made: boolean } {
    if (key === undefined) {
      return { test: this.create(input, owner), made: true };
    }
    const hash = createHash("sha256")
      .update(JSON.stringify(input))
      .digest("hex");
    const before = this.parts.records.db
      .select()
      .from(tests)
      .where(and(eq(tests.ownerId, owner.id), eq(tests.idempotencyKey, key)))
      .get();
    if (before) {
      if (before.idempotencyHash !== hash) {
        throw new Problem(
          "conflict",
          "This Idempotency-Key was used for a different test",
        );
      }
      return { test: this.view(before), made: false };
    }
    const test = this.create(input, owner);
    const row = this.get(test.id, owner, "change");
    this.write(row, { idempotencyKey: key, idempotencyHash: hash });
    return { test, made: true };
  }

  create(
    input: NewTest,
    owner: UserCaller,
    { auto = false }: { auto?: boolean } = {},
  ): Test {
    const { settings } = this.parts;
    const { build, install, systems, record, timeZone, locale, host } = input;
    const longest = limitsFor(owner.role, settings).maxMinutes * 60;
    const lifetimeSeconds = input.lifetimeSeconds ?? longest;
    if (lifetimeSeconds > longest) {
      throw new Problem(
        "bad_request",
        `A machine can be open for ${longest} seconds at most`,
      );
    }
    try {
      new Intl.DateTimeFormat("en", { timeZone });
    } catch {
      throw new Problem("bad_request", `There is no time zone ${timeZone}`);
    }
    if (install !== undefined && build !== undefined) {
      this.remember(build, install, systems, owner);
    }
    return this.start({ ...input, auto }, owner, {
      ...(build !== undefined && { build }),
      ...(install !== undefined && { install }),
      systems,
      network: {
        mode: input.network?.mode ?? settings.get("network.mode"),
        conditions: input.network?.conditions ?? {},
      },
      record: this.records(record),
      lifetimeSeconds,
      timeZone,
      locale,
      ...(host !== undefined && { host }),
    });
  }

  /** The next test of this app starts with what was chosen for this one. */
  private remember(
    buildId: string,
    mode: InstallMode,
    systems: TestSystem[],
    owner: UserCaller,
  ) {
    const { apps } = this.parts;
    const { app } = apps.getBuild(buildId, owner, "see");
    if (can(owner, "change", app)) {
      apps.setMode(
        app,
        systems.map(({ system }) => system),
        mode,
      );
    }
  }

  /** Opens the same machines once more as a new test. */
  runAgain(row: TestRow, owner: UserCaller): Test {
    const { maxMinutes } = limitsFor(owner.role, this.parts.settings);
    const longest = maxMinutes * 60;
    const { lifetimeSeconds, host, ...setup } = row.setup;
    return this.start({ ...row, auto: false }, owner, {
      ...setup,
      // One that was removed can't be asked for any more.
      ...(host !== undefined && this.parts.hosts.find(host) && { host }),
      lifetimeSeconds: Math.min(lifetimeSeconds, longest),
    });
  }

  private start(
    {
      name,
      private: isPrivate,
      auto,
    }: Pick<TestRow, "name" | "private" | "auto">,
    owner: UserCaller,
    setup: TestSetup,
  ): Test {
    const { records, queue, apps, hosts } = this.parts;
    if (setup.host !== undefined && !hosts.find(setup.host)) {
      throw new Problem("not_found", "There is no such host");
    }
    const build =
      setup.build === undefined
        ? null
        : this.withFiles(apps.getBuild(setup.build, owner, "see"));
    // A test run again keeps nothing of how it was opened before.
    const { idleSeconds: _, ...asked } = setup;
    const kept: TestSetup =
      owner.via.type === "key"
        ? {
            ...asked,
            idleSeconds:
              this.parts.settings.get("machines.keyIdleMinutes") * 60,
          }
        : asked;
    const row = atomic(records.db, () => {
      const test = records.db
        .insert(tests)
        .values({
          id: newId("t"),
          name,
          ownerId: owner.id,
          ownerName: records.person(owner.id)?.name ?? null,
          private: isPrivate,
          setup: kept,
          createdAt: new Date().toISOString(),
          appId: build?.app.id ?? null,
          auto,
        })
        .returning()
        .get();
      this.addTo(test, kept.systems, build, owner);
      return test;
    });
    this.follow(row.id);
    for (const machine of records.ofTest(row.id)) records.publish(machine);
    queue.place();
    if (build) apps.publish(build.app.id);
    return this.view(row);
  }

  private withFiles({
    app,
    build,
  }: Pick<TestBuild, "app" | "build">): TestBuild {
    if (build.state !== "ready") {
      throw new Problem(
        "not_ready",
        build.state === "fetching"
          ? "The files of this build are still downloading"
          : "The files of this build could not be downloaded",
      );
    }
    return { app, build, files: this.parts.apps.files(build.id) };
  }

  /** The file of the build that goes on a system, or null for a web build. */
  private fileFor(
    { app, build, files }: TestBuild,
    { system, file }: TestSystem,
    name: string,
  ): string | null {
    const { apps, builds } = this.parts;
    if (build.url !== null) {
      if (file === undefined) return null;
      throw new Problem("bad_request", "A web build has no files");
    }
    const id = file ?? apps.picks(app, build, files, [system])[0]?.file;
    if (id == null) {
      throw new Problem(
        "bad_request",
        `No file of this build works on ${name}. Pick one on the page of the app or leave this system out`,
      );
    }
    const found = files.find((one) => one.id === id);
    if (!found) throw new Problem("not_found", "This build has no such file");
    if (found.state !== "ready") {
      builds.want(found);
      throw new Problem(
        "not_ready",
        `${found.name} is downloading now. Try again when it is here`,
      );
    }
    return found.id;
  }

  /** Puts machines into the queue. */
  private addTo(
    test: TestRow,
    wanted: TestSystem[],
    build: TestBuild | null,
    by: UserCaller,
  ) {
    const { records, systems, hosts, settings } = this.parts;
    const { windows, maxMemoryMb } = limitsFor(by.role, settings);
    this.assertNotTooMany(test, wanted.length);
    const { host } = test.setup;
    const network = this.networkFor(test);
    for (const { system: id, size: asked, file } of wanted) {
      const offer = systems.get(id);
      if (offer.family === "windows" && !windows) {
        throw new Problem("forbidden", "Only admins can open Windows here");
      }
      if (!offer.hosts.some(({ state }) => state === "ready")) {
        throw new Problem("not_ready", `${offer.name} is not built yet`);
      }
      const chosen = offer.hosts.find((one) => one.id === host);
      if (host !== undefined && chosen?.state !== "ready" && hosts.find(host)) {
        throw new Problem(
          "not_ready",
          `${offer.name} is not built on the chosen host`,
        );
      }
      if (file !== undefined && !build) {
        throw new Problem("bad_request", "A file needs a build it is from");
      }
      const buildFile = build
        ? this.fileFor(build, { system: id, file }, offer.name)
        : null;
      const size = asked
        ? offer.sizes.find(
            ({ cpus, memoryMb }) =>
              cpus === asked.cpus && memoryMb === asked.memoryMb,
          )
        : (offer.sizes.find((one) => fits(one, maxMemoryMb)) ?? offer.sizes[0]);
      if (size && !fits(size, maxMemoryMb)) {
        throw new Problem(
          "forbidden",
          `Your machines can have ${maxMemoryMb} MB of memory at most`,
        );
      }
      if (!size) {
        throw new Problem("bad_request", `${offer.name} has no such size`);
      }
      const at = new Date().toISOString();
      const machine = newId("m");
      const { name, family, version, form } = offer;
      records.db
        .insert(machineTable)
        .values({
          id: machine,
          testId: test.id,
          systemId: id,
          system: { id, name, family, version, form },
          ...size,
          run: 1,
          state: {
            state: "queued",
            machine,
            run: 1,
            at,
            place: 1,
            reason: "opening",
            message: "",
          },
          network,
          lifetimeSeconds: test.setup.lifetimeSeconds,
          closeAsked: false,
          createdAt: at,
          buildFile,
          about: {
            app: build ? testedApp(build, buildFile) : null,
            hostName: null,
            systemBuiltAt: null,
          },
        })
        .run();
    }
  }

  private assertNotTooMany({ id, ownerId }: TestRow, more: number) {
    const { records } = this.parts;
    if (records.ofTest(id).length + more > MAX_MACHINES) {
      throw new Problem(
        "conflict",
        `A test can have ${MAX_MACHINES} machines at most`,
      );
    }
    if (ownerId === null) return;
    const open = records.db
      .select({ n: count() })
      .from(machineTable)
      .innerJoin(tests, eq(tests.id, machineTable.testId))
      .where(and(eq(tests.ownerId, ownerId), isNull(machineTable.endedAt)))
      .get();
    if ((open?.n ?? 0) + more > MAX_OPEN) {
      throw new Problem(
        "conflict",
        `One person can have ${MAX_OPEN} machines in the queue`,
      );
    }
  }

  /** Adds a machine to a test that still runs. */
  addMachine(row: TestRow, system: TestSystem, by: UserCaller): MachineRow {
    const { records, queue } = this.parts;
    if (row.endedAt !== null) {
      throw new Problem("conflict", "This test is over. Run it again instead");
    }
    const { apps } = this.parts;
    let build: TestBuild | null = null;
    if (row.setup.build !== undefined) {
      const found = apps.findBuild(row.setup.build);
      const app = found && apps.find(found.appId);
      if (!found || !app) {
        throw new Problem("not_found", "The build of this test was deleted");
      }
      build = this.withFiles({ app, build: found });
    }
    const added = atomic(records.db, () => {
      this.addTo(row, [system], build, by);
      const setup = {
        ...row.setup,
        systems: [...row.setup.systems, system],
      };
      this.write(row, { setup });
      return records.ofTest(row.id).at(-1);
    });
    if (!added) throw new Error("the machine was not added");
    records.publish(added);
    queue.place();
    return records.find(added.id) ?? added;
  }

  /** What a person said about a test, or null to take it back. */
  mark(row: TestRow, mark: TestRow["mark"]): TestRow {
    const after = this.write(row, { mark });
    this.follow(row.id);
    return after;
  }

  change(row: TestRow, change: TestChange): TestRow {
    const { records, events } = this.parts;
    if (Object.keys(change).length === 0) return row;
    const after = this.write(row, change);
    if (after.private && !row.private) {
      // Everyone who could see it until now has to drop it.
      events.publish(
        "test.deleted",
        { id: row.id },
        (to) => can(to, "see", row) && !can(to, "see", after),
      );
    }
    this.follow(row.id);
    if (after.private !== row.private) {
      for (const machine of records.ofTest(row.id)) records.publish(machine);
    }
    return after;
  }

  /** Another person has it from now on. */
  give(row: TestRow, ownerId: string): void {
    this.write(row, { ownerId });
    this.follow(row.id);
  }

  /** The same network for every machine of a test that is open or waits. */
  async setNetwork(
    row: TestRow,
    network: Machine["network"],
    byId: string,
  ): Promise<void> {
    const { records, machines } = this.parts;
    await machines.setNetworkOfAll(records.ofTest(row.id), network, byId);
  }

  /** A machine added later gets the network that all the open ones share. */
  private networkFor(test: TestRow): Machine["network"] {
    const open = this.parts.records
      .ofTest(test.id)
      .filter(({ endedAt }) => endedAt === null);
    const [first, ...others] = open.map(({ network }) => network);
    if (!first) return test.setup.network;
    const text = JSON.stringify(first);
    return others.every((other) => JSON.stringify(other) === text)
      ? first
      : test.setup.network;
  }

  /** Closes every machine that is still open. */
  close(row: TestRow, byId: string | null): void {
    const { records, machines } = this.parts;
    for (const machine of records.ofTest(row.id)) machines.close(machine, byId);
  }

  /** Closes and forgets a test with everything that belongs to it. */
  remove(row: TestRow, byId: string): void {
    const { records, events, queue } = this.parts;
    this.close(row, byId);
    const audience = records.audience(row.id);
    const machines = records.ofTest(row.id);
    records.db.delete(tests).where(eq(tests.id, row.id)).run();
    this.told.delete(row.id);
    for (const { id } of machines) records.setLive(id, {});
    events.publish("test.deleted", { id: row.id }, audience);
    queue.look();
  }
}
