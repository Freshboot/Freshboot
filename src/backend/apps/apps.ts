/** Apps and their builds as they are in the database, and the news about them. */
import {
  and,
  asc,
  count,
  desc,
  eq,
  isNotNull,
  isNull,
  like,
  lt,
  or,
} from "drizzle-orm";
import type { z } from "zod";
import type { PageQuery } from "../../types/api.ts";
import type { InstallMode } from "../../types/host-protocol.ts";
import {
  defaultOpenSettings,
  type App,
  type AppChange,
  type Build,
  type BuildFile,
  type OpenSettings,
  type Pick,
} from "../../types/apps.ts";
import type { UserCaller } from "../auth/caller.ts";
import { can, type Caller } from "../auth/permissions.ts";
import { DAY_MS } from "../auth/sessions.ts";
import type { Db } from "../db/database.ts";
import type { EventBus } from "../events/bus.ts";
import type { Systems } from "../hosts/systems.ts";
import { Problem } from "../http/errors.ts";
import { follows } from "../follow/tables.ts";
import { tests } from "../machines/tables.ts";
import type { Records } from "../machines/records.ts";
import { knownSystems, match } from "./match.ts";
import type { AppStore } from "./store.ts";
import {
  apps,
  buildFiles,
  builds,
  type AppRow,
  type BuildFileRow,
  type BuildRow,
} from "./tables.ts";

interface Parts {
  db: Db;
  records: Records;
  systems: Systems;
  events: EventBus;
  store: AppStore;
}

interface ListQuery extends z.output<typeof PageQuery> {
  q?: string | undefined;
}

export class Apps {
  /** How far the downloads of a build are. */
  readonly progress = new Map<string, NonNullable<Build["progress"]>>();
  private readonly parts: Parts;

  constructor(parts: Parts) {
    this.parts = parts;
  }

  /** An app this caller may see, or change. */
  get(id: string, caller: Caller, action: "see" | "change"): AppRow {
    const row = this.find(id);
    if (!row || !can(caller, "see", row)) {
      throw new Problem("not_found", "There is no such app");
    }
    if (!can(caller, action, row)) {
      throw new Problem("forbidden", "This app belongs to someone else");
    }
    return row;
  }

  find(id: string): AppRow | undefined {
    return this.parts.db.select().from(apps).where(eq(apps.id, id)).get();
  }

  findBuild(id: string): BuildRow | undefined {
    return this.parts.db.select().from(builds).where(eq(builds.id, id)).get();
  }

  /** A build and its app, for someone who may see or change them. */
  getBuild(id: string, caller: Caller, action: "see" | "change") {
    const build = this.findBuild(id);
    const app = build && this.find(build.appId);
    if (!build || !app || !can(caller, "see", app)) {
      throw new Problem("not_found", "There is no such build");
    }
    if (!can(caller, action, app)) {
      throw new Problem("forbidden", "This app belongs to someone else");
    }
    return { app, build };
  }

  files(buildId: string): BuildFileRow[] {
    return this.parts.db
      .select()
      .from(buildFiles)
      .where(eq(buildFiles.buildId, buildId))
      .orderBy(asc(buildFiles.position))
      .all();
  }

  /** Every system somebody can open, and those every host knows to build. */
  systemIds(): string[] {
    const offered = this.parts.systems.list().map(({ id }) => id);
    return [...new Set([...offered, ...knownSystems])];
  }

  picks(
    app: AppRow,
    build: BuildRow,
    files: BuildFileRow[] = this.files(build.id),
    systems: string[] = this.systemIds(),
  ): Pick[] {
    if (build.url !== null) {
      return systems.map((system) => ({
        system,
        file: null,
        why: "It opens in the browser of the machine",
        chosen: false,
      }));
    }
    const rules = Object.fromEntries(
      Object.entries(app.rules)
        .filter(([, rule]) => rule.since <= build.number)
        .map(([system, rule]) => [system, rule.pattern]),
    );
    return match(files, systems, {
      appName: app.name,
      rules,
      chosen: build.chosen,
    });
  }

  buildView(app: AppRow, build: BuildRow): Build {
    const files = this.files(build.id);
    return {
      id: build.id,
      app: { id: app.id, name: app.name },
      number: build.number,
      version: build.version,
      notes: build.notes,
      state: build.state,
      error: build.error,
      progress: this.progress.get(build.id) ?? null,
      url: build.url,
      source: build.source,
      ci: build.ci,
      files: files.map(fileView),
      picks: this.picks(app, build, files),
      createdAt: build.createdAt,
      by: this.parts.records.person(build.byId),
    };
  }

  /**
   * Without a caller only what everyone who sees the app may know, for news
   * that go to all of them.
   */
  view(app: AppRow, caller?: Caller): App {
    const { db, records } = this.parts;
    const all = db
      .select()
      .from(builds)
      .where(eq(builds.appId, app.id))
      .orderBy(desc(builds.number))
      .all();
    // What a pull request tries out is not the newest of the app.
    const newest = all.find((build) => !ofPullRequest(build)) ?? all[0];
    const sizes = new Map<string, number>();
    for (const build of all) {
      for (const { sha256, size } of this.files(build.id)) {
        if (sha256 !== null) sizes.set(sha256, size ?? 0);
      }
    }
    const covers = newest
      ? this.picks(app, newest)
          .filter((pick) => pick.file !== null || newest.url !== null)
          .map(({ system }) => system)
      : [];
    const test = db
      .select()
      .from(tests)
      .where(eq(tests.appId, app.id))
      .orderBy(desc(tests.createdAt), desc(tests.id))
      .all()
      .find((row) =>
        caller ? can(caller, "see", row) : row.private === false,
      );
    return {
      id: app.id,
      name: app.name,
      owner: records.person(app.ownerId),
      private: app.private,
      icon: app.iconType !== null,
      keepBuilds: app.keepBuilds,
      builds: all.length,
      size: [...sizes.values()].reduce((sum, size) => sum + size, 0),
      newest: newest
        ? {
            id: newest.id,
            number: newest.number,
            version: newest.version,
            state: newest.state,
            createdAt: newest.createdAt,
          }
        : null,
      covers,
      lastTest: test
        ? {
            id: test.id,
            name: test.name,
            state: this.testState(test.id),
            createdAt: test.createdAt,
          }
        : null,
      install: app.install,
      follow: this.follow(app.id),
      createdAt: app.createdAt,
    };
  }

  private follow(appId: string): App["follow"] {
    const row = this.parts.db
      .select({
        repo: follows.path,
        error: follows.error,
        failures: follows.failures,
      })
      .from(follows)
      .where(eq(follows.appId, appId))
      .get();
    return row
      ? { repo: row.repo, failing: row.error !== null && row.failures > 0 }
      : null;
  }

  private testState(id: string) {
    const { records } = this.parts;
    const open = records.ofTest(id).filter(({ endedAt }) => endedAt === null);
    if (open.length === 0) return "finished";
    const states = open.map((machine) => records.view(machine));
    if (states.some((m) => m.lost || m.state.state === "failed")) {
      return "problem";
    }
    if (states.every(({ host }) => host === null)) return "queued";
    return states.every((m) => ["queued", "starting"].includes(m.state.state))
      ? "opening"
      : "running";
  }

  /** Newest first, only what the caller may see. */
  list(caller: UserCaller, { limit, cursor, q }: ListQuery) {
    const [at = "", id = ""] = cursor?.split("/") ?? [];
    const rows = this.parts.db
      .select()
      .from(apps)
      .where(
        and(
          can(caller, "admin")
            ? undefined
            : or(eq(apps.private, false), eq(apps.ownerId, caller.id)),
          q ? like(apps.name, `%${q.replace(/[%_]/g, "")}%`) : undefined,
          cursor
            ? or(
                lt(apps.createdAt, at),
                and(eq(apps.createdAt, at), lt(apps.id, id)),
              )
            : undefined,
        ),
      )
      .orderBy(desc(apps.createdAt), desc(apps.id))
      .limit(limit + 1)
      .all();
    const items = rows.slice(0, limit);
    const last = items.at(-1);
    return {
      items: items.map((row) => this.view(row, caller)),
      next: rows.length > limit && last ? `${last.createdAt}/${last.id}` : null,
    };
  }

  /** The builds of an app, newest first. The cursor is a build number. */
  builds(app: AppRow, { limit, cursor }: z.output<typeof PageQuery>) {
    const before = cursor === undefined ? null : Number(cursor);
    if (before !== null && !Number.isSafeInteger(before)) {
      throw new Problem("bad_request", "The cursor points at nothing");
    }
    const rows = this.parts.db
      .select()
      .from(builds)
      .where(
        and(
          eq(builds.appId, app.id),
          before === null ? undefined : lt(builds.number, before),
        ),
      )
      .orderBy(desc(builds.number))
      .limit(limit + 1)
      .all();
    const items = rows.slice(0, limit);
    const last = items.at(-1);
    return {
      items: items.map((build) => this.buildView(app, build)),
      next: rows.length > limit && last ? String(last.number) : null,
    };
  }

  private write(app: AppRow, change: Partial<AppRow>): AppRow {
    return this.parts.db
      .update(apps)
      .set(change)
      .where(eq(apps.id, app.id))
      .returning()
      .get();
  }

  change(app: AppRow, change: AppChange): AppRow {
    if (Object.keys(change).length === 0) return app;
    const after = this.write(app, change);
    if (after.private && !app.private) {
      // Everyone who could see it until now has to drop it.
      this.parts.events.publish(
        "app.deleted",
        { id: app.id },
        (to) => can(to, "see", app) && !can(to, "see", after),
      );
    }
    if (change.keepBuilds !== undefined) this.prune(after);
    this.publish(app.id);
    return this.find(app.id) ?? after;
  }

  /** Another person has it from now on. */
  give(app: AppRow, ownerId: string): void {
    this.write(app, { ownerId });
    this.publish(app.id);
  }

  setOpen(app: AppRow, system: string, open: OpenSettings | null): void {
    this.setInstall(app, { [system]: open });
  }

  /** Changes only how the app gets on some systems. */
  setMode(app: AppRow, systems: string[], mode: InstallMode): void {
    const settings = systems.map((system) => {
      const now = app.install[system] ?? defaultOpenSettings;
      return [system, { ...now, mode }] as const;
    });
    if (settings.some(([system]) => app.install[system]?.mode !== mode)) {
      this.setInstall(app, Object.fromEntries(settings));
    }
  }

  private setInstall(app: AppRow, change: Record<string, OpenSettings | null>) {
    const plain = JSON.stringify(defaultOpenSettings);
    const all = Object.entries({ ...app.install, ...change });
    const install = Object.fromEntries(
      all.filter((one): one is [string, OpenSettings] => {
        return one[1] !== null && JSON.stringify(one[1]) !== plain;
      }),
    );
    this.write(app, { install });
    this.publish(app.id);
  }

  remove(app: AppRow): void {
    const { db, events, store } = this.parts;
    const hashes: (string | null)[] = [];
    for (const { id } of db
      .select({ id: builds.id })
      .from(builds)
      .where(eq(builds.appId, app.id))
      .all()) {
      hashes.push(...this.files(id).map(({ sha256 }) => sha256));
    }
    db.delete(apps).where(eq(apps.id, app.id)).run();
    store.release(hashes);
    events.publish("app.deleted", { id: app.id }, (to) => can(to, "see", app));
  }

  removeBuild(app: AppRow, build: BuildRow): void {
    const { db, events, store } = this.parts;
    const hashes = this.files(build.id).map(({ sha256 }) => sha256);
    db.delete(builds).where(eq(builds.id, build.id)).run();
    this.progress.delete(build.id);
    store.release(hashes);
    events.publish("build.deleted", { id: build.id, app: app.id }, (to) =>
      can(to, "see", app),
    );
    this.publish(app.id);
  }

  /** Whether a test with open machines uses this build. */
  private inUse(build: BuildRow): boolean {
    const open = this.parts.db
      .select({ setup: tests.setup })
      .from(tests)
      .where(and(eq(tests.appId, build.appId), isNull(tests.endedAt)))
      .all();
    return open.some(({ setup }) => setup.build === build.id);
  }

  /**
   * Deletes what is older than the builds the app keeps, and what a newer build
   * of the same pull request replaced. Those of pull requests don't count for
   * the number the app keeps.
   */
  prune(app: AppRow): void {
    const all = this.newestFirst(app.id);
    const ordinary = all.filter((build) => !ofPullRequest(build));
    const old = app.keepBuilds === null ? [] : ordinary.slice(app.keepBuilds);
    const ready = new Set<string>();
    for (const build of all) {
      const key = ofPullRequest(build);
      if (!key) continue;
      // Until the newer one is here, the one before is all there is.
      if (ready.has(key)) old.push(build);
      else if (build.state === "ready") ready.add(key);
    }
    for (const build of old) {
      if (build.state !== "fetching" && !this.inUse(build)) {
        this.removeBuild(app, build);
      }
    }
  }

  /**
   * Removes the builds of pull requests nothing was pushed to for some days,
   * and what could not be removed while a test used it. Gives what expired.
   */
  expire(days: number, now = Date.now()): { app: AppRow; build: BuildRow }[] {
    const appIds = this.parts.db
      .selectDistinct({ id: builds.appId })
      .from(builds)
      .where(isNotNull(builds.ci))
      .all();
    const expired = [];
    for (const { id } of appIds) {
      const app = this.find(id);
      if (!app) continue;
      this.prune(app);
      const all = this.newestFirst(app.id);
      const pushed = new Map<string, number>();
      for (const build of all) {
        const key = ofPullRequest(build);
        if (key && !pushed.has(key)) {
          pushed.set(key, Date.parse(build.createdAt));
        }
      }
      for (const build of all) {
        const key = ofPullRequest(build);
        const last = key ? pushed.get(key) : undefined;
        if (last === undefined || last + days * DAY_MS > now) continue;
        if (build.state !== "fetching" && !this.inUse(build)) {
          this.removeBuild(app, build);
          expired.push({ app, build });
        }
      }
    }
    return expired;
  }

  private newestFirst(appId: string): BuildRow[] {
    return this.parts.db
      .select()
      .from(builds)
      .where(eq(builds.appId, appId))
      .orderBy(desc(builds.number))
      .all();
  }

  buildCount(appId: string): number {
    const row = this.parts.db
      .select({ n: count() })
      .from(builds)
      .where(eq(builds.appId, appId))
      .get();
    return row?.n ?? 0;
  }

  publish(appId: string): void {
    const app = this.find(appId);
    if (!app) return;
    this.parts.events.publish("app.changed", this.view(app), (to) =>
      can(to, "see", app),
    );
  }

  publishBuild(buildId: string): void {
    const build = this.findBuild(buildId);
    const app = build && this.find(build.appId);
    if (!build || !app) return;
    this.parts.events.publish(
      "build.changed",
      this.buildView(app, build),
      (to) => can(to, "see", app),
    );
  }
}

/** Names the pull request a build is of, or gives null. */
const ofPullRequest = ({ ci }: BuildRow) =>
  ci?.pullRequest == null ? null : `${ci.repo.toLowerCase()}#${ci.pullRequest}`;

const fileView = ({
  id,
  name,
  size,
  sha256,
  state,
  error,
  url,
  info,
}: BuildFileRow): BuildFile => ({
  id,
  name,
  size,
  sha256,
  state,
  error,
  url,
  info,
});
