/**
 * Apps that follow a repo. Each check lists its releases, makes a build of a
 * new one once its files stopped changing, and opens the test of the app.
 */
import { createHash } from "node:crypto";
import { and, eq, isNotNull, lte, or } from "drizzle-orm";
import type { Follow, NewFollow } from "../../types/follow.ts";
import { defaultOpenSettings } from "../../types/apps.ts";
import type { Apps } from "../apps/apps.ts";
import { installable, type Builds } from "../apps/builds.ts";
import {
  findLink,
  providers,
  RateLimited,
  type Asset,
  type Release,
  type Repo,
} from "../apps/providers/index.ts";
import {
  builds as buildTable,
  type AppRow,
  type BuildRow,
} from "../apps/tables.ts";
import type { UserCaller } from "../auth/caller.ts";
import type { Vault } from "../crypto/vault.ts";
import { atomic, type Db } from "../db/database.ts";
import type { Systems } from "../hosts/systems.ts";
import { Problem } from "../http/errors.ts";
import { readAppLink } from "../http/safe-fetch.ts";
import { log } from "../log.ts";
import type { Operations } from "../machines/operations.ts";
import type { Records } from "../machines/records.ts";
import { tests as testTable } from "../machines/tables.ts";
import type { Tests } from "../machines/tests.ts";
import type { Settings } from "../settings/settings.ts";
import type { Users } from "../users/users.ts";
import { matchesTag } from "./glob.ts";
import type { Notifier } from "./notify.ts";
import {
  followReleases,
  follows,
  type FollowReleaseRow,
  type FollowRow,
} from "./tables.ts";
import { limitsFor } from "../auth/limits.ts";

const MINUTE = 60_000;
const TICK_MS = 15_000;
/** Two looks this far apart with the same files mean they are all there. */
const SETTLE_MS = 2 * MINUTE;
/** A release with new files is looked at again after this. */
const AGAIN_MS = 5 * MINUTE;
/** A release nothing happened to for this long is complete at once. */
const OLD_MS = 60 * MINUTE;
/** After this many checks that did not work it slows down. */
const SLOW_AFTER = 3;
/** And after this many the owner is told. */
const TELL_AFTER = 5;
const MAX_WAIT_MS = 24 * 60 * MINUTE;
/** More new releases than this at once are left out. */
const MOST_AT_ONCE = 3;
/** Stands for the files of a build that was there before the follow. */
const ADOPTED = "adopted";
const PRERELEASE = /[-.](alpha|beta|rc|pre|preview|nightly|dev)([-.\d]|$)/i;

interface Parts {
  db: Db;
  vault: Vault;
  apps: Apps;
  builds: Builds;
  tests: Tests;
  records: Records;
  operations: Operations;
  systems: Systems;
  settings: Settings;
  users: Users;
  notify: Notifier;
}

const signatureOf = (assets: Asset[]) =>
  createHash("sha256")
    .update(
      JSON.stringify(
        assets.map((a) => [a.name, a.size, a.version, a.uploading]).sort(),
      ),
    )
    .digest("hex");

/** When something last happened to a release. */
const changedAt = (release: Release, assets: Asset[]) =>
  Math.max(
    0,
    ...[release.publishedAt, ...assets.map(({ at }) => at)].map((at) =>
      at ? Date.parse(at) : 0,
    ),
  );

export class Follows {
  /** Tests move it. */
  now = () => Date.now();
  private readonly parts: Parts;
  private readonly running = new Map<string, Promise<void>>();
  /** Servers that said to wait, by their API and token. */
  private readonly paused = new Map<string, number>();
  private readonly timer: NodeJS.Timeout;
  private closed = false;

  constructor(parts: Parts) {
    this.parts = parts;
    this.timer = setInterval(() => void this.tick(), TICK_MS).unref();
    parts.builds.fetching.news.on("finished", (id) =>
      this.soon(() => this.built(id)),
    );
    parts.records.news.on("changed", ({ testId }) =>
      this.soon(() => this.watchTest(testId)),
    );
    parts.operations.news.on("ended", ({ machineId }) => {
      const test = parts.records.find(machineId)?.testId;
      if (test) this.soon(() => this.watchTest(test));
    });
  }

  private soon(work: () => void): void {
    setImmediate(() => {
      if (this.closed) return;
      try {
        work();
      } catch (error) {
        log.error("a follow could not go on", { error });
      }
    });
  }

  /** Checks what is due. */
  async tick(): Promise<void> {
    if (this.closed) return;
    const { db } = this.parts;
    const due = db
      .select({ id: follows.appId })
      .from(follows)
      .where(lte(follows.nextAt, this.iso()))
      .orderBy(follows.nextAt)
      .all();
    for (const { id } of due) {
      if (this.closed) return;
      await this.check(id);
    }
    // What a restart or a full queue left open.
    const open = db
      .select()
      .from(followReleases)
      .where(
        or(eq(followReleases.pending, true), isNotNull(followReleases.testId)),
      )
      .all();
    for (const row of open) {
      if (row.pending && row.buildId) this.built(row.buildId);
      if (row.testId) this.watchTest(row.testId);
    }
  }

  private iso(time = this.now()) {
    return new Date(time).toISOString();
  }

  private find(appId: string): FollowRow | undefined {
    return this.parts.db
      .select()
      .from(follows)
      .where(eq(follows.appId, appId))
      .get();
  }

  private write(appId: string, change: Partial<FollowRow>): void {
    this.parts.db
      .update(follows)
      .set(change)
      .where(eq(follows.appId, appId))
      .run();
  }

  private releasesOf(appId: string): FollowReleaseRow[] {
    return this.parts.db
      .select()
      .from(followReleases)
      .where(eq(followReleases.appId, appId))
      .all();
  }

  private writeRelease(
    appId: string,
    tag: string,
    change: Partial<FollowReleaseRow>,
  ): void {
    this.parts.db
      .update(followReleases)
      .set(change)
      .where(and(eq(followReleases.appId, appId), eq(followReleases.tag, tag)))
      .run();
  }

  private tokenOf(row: FollowRow): string | null {
    return row.token === null
      ? null
      : this.parts.vault.open(`follow-token:${row.appId}`, row.token);
  }

  /** The token it asks with: its own, or that of the owner for github.com. */
  private askToken(row: FollowRow, app: AppRow): string | null {
    const own = this.tokenOf(row);
    if (own !== null) return own;
    const { githubApi } = this.parts.builds.where(null);
    return row.api === githubApi
      ? this.parts.builds.tokens.of(app.ownerId)
      : null;
  }

  view(appId: string): Follow | null {
    const row = this.find(appId);
    if (!row) return null;
    const releases = this.releasesOf(appId);
    const listed = row.listing.map(({ tag }) => tag);
    const waiting = releases.filter(
      (one) => !one.skipped && one.seen !== one.built,
    );
    const latest = listed
      .map((tag) => releases.find((one) => one.tag === tag && one.buildId))
      .find(Boolean);
    return {
      provider: row.kind,
      repo: row.path,
      url: `${row.base}/${row.path}`,
      prereleases: row.prereleases,
      tagPattern: row.tagPattern,
      tokenSet: row.token !== null,
      minutes: row.minutes,
      test: row.test,
      checkedAt: row.checkedAt,
      nextAt: row.nextAt,
      error: row.error,
      failures: row.failures,
      waiting: waiting.map(({ tag }) => tag),
      latest: latest?.buildId
        ? { tag: latest.tag, build: latest.buildId }
        : null,
      message: row.message,
    };
  }

  /** Starts to follow a repo, or changes how. Ends with a first check. */
  async set(app: AppRow, input: NewFollow): Promise<void> {
    // No check may run while the follow changes under it.
    while (this.running.has(app.id)) await this.running.get(app.id);
    const done = this.apply(app, input).finally(() =>
      this.running.delete(app.id),
    );
    this.running.set(
      app.id,
      done.catch(() => {}),
    );
    await done;
  }

  private async apply(app: AppRow, input: NewFollow): Promise<void> {
    const { db, vault, builds } = this.parts;
    const old = this.find(app.id);
    const url = readAppLink(input.link);
    const given = input.token ?? null;
    // A token is only asked with on the server it was given for.
    const sameServer = old !== undefined && url.origin === urlOf(old).origin;
    const kept =
      input.token === undefined && old && sameServer ? this.tokenOf(old) : null;
    const token = given ?? kept;
    const found = await findLink(url, builds.where(token));
    if (!found) {
      throw new Problem(
        "bad_request",
        "That is not a repo on GitHub, GitLab, Gitea or Forgejo",
      );
    }
    const { repo } = found;
    if (!this.parts.apps.find(app.id)) {
      throw new Problem("not_found", "There is no such app");
    }
    const row: FollowRow = {
      appId: app.id,
      ...repo,
      prereleases: input.prereleases,
      tagPattern: input.tagPattern,
      token:
        token === null ? null : vault.seal(`follow-token:${app.id}`, token),
      minutes: input.minutes,
      test: input.test,
      since: null,
      validator: null,
      listing: [],
      checkedAt: null,
      nextAt: this.iso(),
      error: null,
      failures: 0,
      message: null,
    };
    // Said now, while somebody is there to read it.
    await providers[repo.kind].list(
      repo,
      builds.where(this.askToken(row, app)),
      null,
    );
    const same =
      old !== undefined && old.api === repo.api && old.path === repo.path;
    const sameChoice =
      same &&
      old.prereleases === input.prereleases &&
      old.tagPattern === input.tagPattern;
    atomic(db, () => {
      if (old && !same) {
        db.delete(followReleases).where(eq(followReleases.appId, app.id)).run();
      }
      db.insert(follows)
        .values({ ...row, since: sameChoice ? old.since : null })
        .onConflictDoUpdate({
          target: follows.appId,
          set: { ...row, since: sameChoice ? old.since : null },
        })
        .run();
    });
    await this.look(app.id);
  }

  remove(appId: string): void {
    this.parts.db.delete(follows).where(eq(follows.appId, appId)).run();
    this.parts.apps.publish(appId);
  }

  /** Looks at the repo now. One look at a time for each app. */
  check(appId: string): Promise<void> {
    let run = this.running.get(appId);
    run ??= this.look(appId)
      .catch((error: unknown) => {
        log.error("a follow could not be checked", { app: appId, error });
      })
      .finally(() => this.running.delete(appId));
    this.running.set(appId, run);
    return run;
  }

  /** The next time, a bit earlier or later so checks spread out. */
  private after(ms: number): string {
    return this.iso(this.now() + ms * (0.9 + Math.random() * 0.2));
  }

  private async look(appId: string): Promise<void> {
    const row = this.find(appId);
    const app = this.parts.apps.find(appId);
    if (!row || !app) return;
    const token = this.askToken(row, app);
    const server = `${row.api}\n${token ?? ""}`;
    const paused = this.paused.get(server) ?? 0;
    if (paused > this.now()) {
      this.write(appId, { nextAt: this.iso(paused) });
      this.parts.apps.publish(appId);
      return;
    }
    try {
      const again = await this.lookAtRepo(row, app, token, server);
      if (!this.find(appId)) return;
      const every = row.minutes * MINUTE;
      const wait = again ? Math.min(every, AGAIN_MS) : every;
      const until = this.paused.get(server) ?? 0;
      this.write(appId, {
        checkedAt: this.iso(),
        nextAt: until > this.now() + wait ? this.iso(until) : this.after(wait),
        error: null,
        failures: 0,
      });
    } catch (error) {
      if (this.closed || !this.find(appId)) return;
      this.fail(row, app, server, error);
    }
    this.parts.apps.publish(appId);
  }

  private fail(row: FollowRow, app: AppRow, server: string, error: unknown) {
    const limited = error instanceof RateLimited;
    if (!(error instanceof Problem)) {
      log.warn("a follow did not work", { app: app.id, error });
    }
    const message =
      error instanceof Problem
        ? error.message
        : "Something went wrong on the server";
    // Waiting because we were told to is not a failure.
    const failures = limited ? row.failures : row.failures + 1;
    const slower = 2 ** Math.max(0, failures - SLOW_AFTER + 1);
    let nextAt = this.after(
      Math.min(row.minutes * MINUTE * slower, MAX_WAIT_MS),
    );
    if (limited) {
      this.paused.set(server, error.until);
      nextAt = this.iso(Math.max(error.until, this.now() + MINUTE));
    }
    this.write(app.id, {
      checkedAt: this.iso(),
      nextAt,
      error: message,
      failures,
    });
    if (!limited && failures === TELL_AFTER) {
      this.parts.notify.tell({
        app,
        kind: "follow_failing",
        data: { reason: message },
        path: `/apps/${app.id}`,
      });
    }
  }

  /** True when a release should be looked at again soon. */
  private async lookAtRepo(
    row: FollowRow,
    app: AppRow,
    token: string | null,
    server: string,
  ): Promise<boolean> {
    const { builds } = this.parts;
    const ask = builds.where(token);
    const provider = providers[row.kind];
    let repo: Repo = {
      kind: row.kind,
      base: row.base,
      api: row.api,
      path: row.path,
    };
    const list = await provider.list(repo, ask, row.validator);
    let releases = row.listing;
    if (list) {
      releases = list.releases;
      if (list.pauseUntil) this.paused.set(server, list.pauseUntil);
      if (list.movedTo) {
        repo = { ...repo, path: list.movedTo };
        this.write(app.id, {
          path: list.movedTo,
          message: `The repo moved to ${list.movedTo}`,
        });
      }
      this.write(app.id, {
        listing: releases,
        validator: list.movedTo ? null : list.validator,
      });
    }
    const matching = releases
      .filter(
        (release) =>
          (row.prereleases ||
            !(release.prerelease ?? PRERELEASE.test(release.tag))) &&
          matchesTag(row.tagPattern, release.tag),
      )
      .sort((a, b) => (b.publishedAt ?? "").localeCompare(a.publishedAt ?? ""));
    this.noteNew(row, app, repo, matching);

    let again = false;
    const rows = new Map(this.releasesOf(app.id).map((r) => [r.tag, r]));
    // Oldest first, so build numbers go up with the releases.
    for (const release of [...matching].reverse()) {
      const known = rows.get(release.tag);
      if (!known || known.skipped) continue;
      // Nothing was said to have changed, so nothing is asked.
      if (!list && known.built !== null && known.seen === known.built) {
        continue;
      }
      const assets = installable(await provider.assets(repo, release, ask));
      if (!this.find(app.id) || this.closed) return false;
      const changed = changedAt(release, assets);
      const fresh = this.now() - changed < OLD_MS;
      const signature = signatureOf(assets);
      if (signature === known.built) {
        this.writeRelease(app.id, release.tag, { seen: signature });
        continue;
      }
      const same = signature === known.seen && known.seenAt !== null;
      const since = same ? Date.parse(known.seenAt!) : this.now();
      this.writeRelease(app.id, release.tag, {
        seen: signature,
        seenAt: this.iso(since),
      });
      const complete =
        assets.length > 0 &&
        !assets.some(({ uploading }) => uploading) &&
        (!fresh || this.now() - since >= SETTLE_MS);
      if (!complete) {
        // One that stays empty is not looked at more often than the rest.
        again ||= fresh;
        continue;
      }
      await this.take(app, { repo, release, assets, token }, signature, known);
    }
    return again;
  }

  /** Writes down which releases are new, and which are left out. */
  private noteNew(
    row: FollowRow,
    app: AppRow,
    repo: Repo,
    matching: Release[],
  ) {
    const { db } = this.parts;
    const known = new Map(this.releasesOf(app.id).map((r) => [r.tag, r]));
    const add = (tag: string, change: Partial<FollowReleaseRow>) => {
      const values = {
        appId: app.id,
        tag,
        skipped: false,
        ...change,
      };
      db.insert(followReleases)
        .values(values)
        .onConflictDoUpdate({
          target: [followReleases.appId, followReleases.tag],
          set: values,
        })
        .run();
    };
    // A release somebody added by hand is not added twice.
    const added = (release: Release) =>
      db
        .select()
        .from(buildTable)
        .where(eq(buildTable.appId, app.id))
        .all()
        .find(
          ({ source }) =>
            source.kind === repo.kind &&
            source.repo === repo.path &&
            source.tag === release.tag,
        );
    if (row.since === null) {
      // The first look takes the newest release and leaves the older ones.
      const [newest, ...older] = matching;
      atomic(db, () => {
        if (newest && !known.get(newest.tag)?.built) {
          const build = added(newest);
          add(
            newest.tag,
            build
              ? { buildId: build.id, built: ADOPTED, seen: ADOPTED }
              : { skipped: false },
          );
        }
        for (const release of older) {
          if (!known.has(release.tag)) add(release.tag, { skipped: true });
        }
        this.write(app.id, { since: newest?.publishedAt ?? this.iso() });
      });
      return;
    }
    const news = matching.filter(
      (release) =>
        !known.has(release.tag) &&
        (release.publishedAt === null || release.publishedAt >= row.since!),
    );
    news.forEach((release, i) => {
      add(release.tag, { skipped: i >= MOST_AT_ONCE });
    });
  }

  /** Makes the build of a complete release, or changes the one it has. */
  private async take(
    app: AppRow,
    source: Parameters<Builds["replace"]>[1],
    signature: string,
    known: FollowReleaseRow,
  ) {
    const { apps, builds, db } = this.parts;
    const { repo, release } = source;
    const old = known.buildId ? apps.findBuild(known.buildId) : undefined;
    const done = { built: signature, seen: signature };
    // What was added by hand is taken as it is the first time.
    if (old && known.built === ADOPTED) {
      this.writeRelease(app.id, release.tag, done);
      return;
    }
    const used =
      old &&
      db
        .select({ setup: testTable.setup })
        .from(testTable)
        .where(eq(testTable.appId, app.id))
        .all()
        .some(({ setup }) => setup.build === old.id);
    if (old && !used) {
      // Said already, or still to be said once the files are here.
      this.writeRelease(app.id, release.tag, done);
      await builds.replace(old, source);
      return;
    }
    const url = `${repo.base}/${repo.path}`;
    const build = builds.fromRelease(
      source,
      { given: app, private: app.private, owner: app.ownerId },
      url,
    );
    this.writeRelease(app.id, release.tag, {
      ...done,
      buildId: build.id,
      pending: true,
    });
    if (old) {
      const version = build.version ?? release.tag;
      this.write(app.id, {
        message: `${version} changed after a test used build ${old.number}, so it is build ${build.number} now`,
      });
      this.parts.notify.tell({
        app,
        kind: "release_changed",
        data: { version, number: build.number },
        path: `/apps/${app.id}`,
        build: build.id,
      });
    }
  }

  /** Tells about the new build of a release and opens its test. */
  private built(buildId: string): void {
    const { db, apps, notify } = this.parts;
    const release = db
      .select()
      .from(followReleases)
      .where(
        and(
          eq(followReleases.buildId, buildId),
          eq(followReleases.pending, true),
        ),
      )
      .get();
    if (!release) return;
    const build = apps.findBuild(buildId);
    const app = apps.find(release.appId);
    const row = this.find(release.appId);
    if (!build || !app || !row || build.state === "fetching") return;
    const version = build.version ?? release.tag;
    const about = { app, build: build.id, path: `/apps/${app.id}` };
    const done = (testId: string | null) =>
      this.writeRelease(app.id, release.tag, { pending: false, testId });
    if (build.state === "failed") {
      done(null);
      notify.tell({
        ...about,
        kind: "download_failed",
        data: { version, reason: build.error?.message },
      });
      return;
    }
    notify.tell({ ...about, kind: "new_build", data: { version } });
    if (!row.test) return done(null);
    try {
      done(this.openTest(app, build, row, version));
    } catch (error) {
      done(null);
      if (!(error instanceof Problem)) {
        log.warn("a test could not be opened", { app: app.id, error });
      }
      notify.tell({
        ...about,
        kind: "test_not_started",
        data: {
          version,
          reason:
            error instanceof Problem
              ? error.message
              : "Something went wrong on the server",
        },
      });
    }
  }

  /** The test of the app for a new build, on the systems that can take it. */
  private openTest(
    app: AppRow,
    build: BuildRow,
    row: FollowRow,
    version: string,
  ): string {
    const { apps, tests, users, systems, settings } = this.parts;
    const user = app.ownerId === null ? undefined : users.find(app.ownerId);
    if (!user || user.disabled || user.role === "viewer") {
      throw new Problem("forbidden", "The owner of the app can't open tests");
    }
    const owner: UserCaller = {
      kind: "user",
      id: user.id,
      name: user.username,
      role: user.role,
      via: { type: "dev" },
    };
    const files = apps.files(build.id);
    const picks = apps.picks(app, build, files, row.test!.systems);
    const offered = systems.list();
    const usable = row.test!.systems.filter((id) => {
      const system = offered.find((one) => one.id === id);
      const file = files.find(
        ({ id: file }) => picks.find((p) => p.system === id)?.file === file,
      );
      return (
        system?.hosts.some(({ state }) => state === "ready") &&
        file?.state === "ready"
      );
    });
    if (usable.length === 0) {
      throw new Problem(
        "not_ready",
        "None of its systems is built and has a file in this release",
      );
    }
    const longest = limitsFor(owner.role, settings).maxMinutes;
    const test = tests.create(
      {
        name: `${app.name} ${version}`.slice(0, 100),
        build: build.id,
        systems: usable.map((system) => ({ system })),
        record: true,
        lifetimeSeconds: Math.min(row.test!.minutes, longest) * 60,
        private: app.private,
        timeZone: "UTC",
        locale: "en-US",
      },
      owner,
      { auto: true },
    );
    return test.id;
  }

  /** Tells once how the test of a new build went. */
  private watchTest(testId: string): void {
    const { db, apps, records, notify } = this.parts;
    const release = db
      .select()
      .from(followReleases)
      .where(eq(followReleases.testId, testId))
      .get();
    if (!release) return;
    const test = records.findTest(testId);
    const app = apps.find(release.appId);
    if (!test || !app) return;
    const outcome = this.outcomeOf(testId, app);
    if (!outcome) return;
    this.writeRelease(app.id, release.tag, { testId: null });
    const build = release.buildId ? apps.findBuild(release.buildId) : null;
    notify.tell({
      app,
      kind: outcome.failed ? "test_failed" : "test_ready",
      data: {
        version: build?.version ?? release.tag,
        test: test.name,
        ...(outcome.failed && { reason: outcome.failed }),
      },
      path: `/tests/${testId}`,
      test: testId,
      ...(build && { build: build.id }),
    });
  }

  /** Null while the machines are still at it. */
  private outcomeOf(
    testId: string,
    app: AppRow,
  ): { failed: string | null } | null {
    const { records, operations } = this.parts;
    let waiting = false;
    for (const machine of records.ofTest(testId)) {
      const name = machine.system.name;
      const done = operations.of(machine.id, machine.run);
      const launch = done.find(({ kind }) => kind === "launch");
      const install = done.find(({ kind }) => kind === "install");
      const settings = app.install[machine.systemId] ?? defaultOpenSettings;
      // Then a person goes on after the install.
      const byHand = settings.mode !== "quiet";
      const last = launch ?? (byHand ? install : undefined);
      for (const step of [install, launch]) {
        if (step && !["running", "done"].includes(step.state)) {
          return {
            failed: `${name}: ${step.error?.message ?? "the app did not open"}`,
          };
        }
      }
      const seen = launch?.result as { outcome?: string } | null | undefined;
      if (seen?.outcome === "no_window") {
        return { failed: `${name}: no window of the app showed up` };
      }
      const added = install?.result as
        { apps: unknown[]; message?: string } | null | undefined;
      const nothing = settings.open === null && added?.apps.length === 0;
      if (!launch && !byHand && nothing) {
        const why = added?.message ?? "the install added nothing to open";
        return { failed: `${name}: ${why}` };
      }
      if (last?.state === "done") continue;
      if (machine.state.state === "failed") {
        return {
          failed: `${name}: ${machine.failure?.message ?? "it failed"}`,
        };
      }
      if (machine.endedAt !== null) {
        return { failed: `${name}: it closed before the app was open` };
      }
      waiting = true;
    }
    return waiting ? null : { failed: null };
  }

  close(): void {
    this.closed = true;
    clearInterval(this.timer);
  }
}

const urlOf = ({ base }: FollowRow) => new URL(base);
