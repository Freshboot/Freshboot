/**
 * Making builds from what a person typed or dropped, and downloading their
 * files.
 */
import { EventEmitter } from "node:events";
import fs from "node:fs";
import { and, asc, eq, sql } from "drizzle-orm";
import type { BuildCi, FileInfo, NewBuild } from "../../types/apps.ts";
import type { ErrorBody } from "../../types/common.ts";
import type { UserCaller } from "../auth/caller.ts";
import { newId } from "../crypto/tokens.ts";
import type { Vault } from "../crypto/vault.ts";
import { atomic, type Db } from "../db/database.ts";
import { Problem } from "../http/errors.ts";
import {
  readAppLink,
  readLink,
  safeFetch,
  type FetchRules,
} from "../http/safe-fetch.ts";
import { log } from "../log.ts";
import type { NetworkRules } from "../machines/network.ts";
import type { Settings } from "../settings/settings.ts";
import type { Apps } from "./apps.ts";
import {
  appStem,
  infoFromName,
  isBeside,
  patternOfName,
  versionOfName,
} from "./classify.ts";
import {
  lengthOf,
  lookAt,
  nameOf,
  safeName,
  save,
  type Looked,
} from "./download.ts";
import {
  findLink,
  looksLikeRelease,
  providers,
  type Asset,
  type FoundLink,
  type Release,
  type Repo,
  type Where,
} from "./providers/index.ts";
import { readFile, type Icon, type ReadResult } from "./read/index.ts";
import { follows } from "../follow/tables.ts";
import { sha256Of, type AppStore } from "./store.ts";
import {
  apps as appTable,
  buildFiles,
  builds,
  githubTokens,
  type AppRow,
  type BuildFileRow,
  type BuildRow,
} from "./tables.ts";
import type { AppUploads } from "./uploads.ts";
import { limitsFor } from "../auth/limits.ts";

const MAX_ASSETS = 200;
/** Downloads can show more files to fetch, but not for ever. */
const MAX_ROUNDS = 3;
const PROGRESS_MS = 500;

interface Parts {
  db: Db;
  apps: Apps;
  store: AppStore;
  uploads: AppUploads;
  settings: Settings;
  network: NetworkRules;
  vault: Vault;
  /** Like https://api.github.com */
  githubApi: string;
}

interface Job {
  abort: AbortController;
  /** The app is new, so what the files say may still name it. */
  madeApp: boolean;
  /** A person chose the name of the new app, so it stays. */
  named?: boolean;
  /** A link that was already asked, for the first file. */
  opened?: Extract<Looked, { kind: "file" }> | undefined;
  done: Promise<void>;
}

/** What the person said about the build, over what the files say. */
interface Said {
  /** The name of a new app, when the person chose it. */
  named?: string | undefined;
  version?: string | undefined;
  /** What a CI job said about its run. */
  ci?: BuildCi | undefined;
}

/** Versions and names come out of files of strangers too. */
const visible = (text: string) => text.replace(/[\p{C}\p{Zl}\p{Zp}]/gu, "");

interface NewApp extends Said {
  given: AppRow | null;
  key: string | null;
  name: string;
  private: boolean;
  /** Null when the account is gone. */
  owner: string | null;
}

interface NewFile {
  name: string;
  size: number | null;
  sha256?: string;
  url?: string;
  fetchUrl?: string;
  version?: string;
  state: BuildFileRow["state"];
  info: FileInfo;
}

/** What the content says, filled up with what the name says. */
function mergeInfo(name: string, { found, failed }: ReadResult) {
  const byName = infoFromName(name);
  if (!found) {
    return failed === "slow"
      ? byName
      : { ...byName, kind: "other" as const, os: null };
  }
  return {
    kind: found.kind,
    installer: found.installer,
    os:
      found.os ??
      (found.kind !== "other" && found.kind === byName.kind ? byName.os : null),
    arch: found.arch ?? byName.arch,
    name: found.name,
    identifier: found.identifier,
    version: found.version,
    minOs: found.minOs,
  };
}

const bodyOf = (error: unknown): ErrorBody => {
  if (error instanceof Problem) return error.body;
  log.warn("a file of a build failed", { error });
  return { code: "internal", message: "Something went wrong on the server" };
};

/** A release that becomes a build or changes one. */
export interface ReleaseSource {
  repo: Repo;
  release: Release;
  assets: Asset[];
  /** The token the files are asked with. */
  token: string | null;
}

/** The files of a release that can be installed. */
export const installable = (assets: Asset[], only: string | null = null) =>
  assets
    .filter((asset) =>
      only === null ? !isBeside(asset.name) : asset.name === only,
    )
    .slice(0, MAX_ASSETS);

const releaseKey = ({ kind, base, path }: Repo) => {
  const { host, pathname } = new URL(base);
  const server =
    kind === "github" && host === "github.com"
      ? "github"
      : `${kind}:${host}${pathname.replace(/\/$/, "")}`;
  return `${server}:${path}`.toLowerCase();
};

const releaseFiles = (assets: Asset[], token: string | null): NewFile[] =>
  assets.map((asset) => {
    const name = safeName(asset.name) ?? "download";
    return {
      name,
      size: asset.size,
      url: asset.url,
      fetchUrl: token ? asset.apiUrl : asset.url,
      version: asset.version,
      state: "remote" as const,
      info: infoFromName(name),
    };
  });

export class Builds {
  /** A build has nothing left to fetch. */
  readonly news = new EventEmitter<{ finished: [buildId: string] }>();
  private readonly parts: Parts;
  private readonly jobs = new Map<string, Job>();
  private closed = false;

  constructor(parts: Parts) {
    this.parts = parts;
  }

  private fetchRules(): FetchRules {
    const { settings, network } = this.parts;
    return { allow: settings.get("links.allow"), own: network.own() };
  }

  tokenOf(userId: string | null): string | null {
    if (userId === null) return null;
    const row = this.parts.db
      .select()
      .from(githubTokens)
      .where(eq(githubTokens.userId, userId))
      .get();
    return row
      ? this.parts.vault.open(`github-token:${userId}`, row.sealed)
      : null;
  }

  setToken(userId: string, token: string | null): void {
    const { db, vault } = this.parts;
    if (token === null) {
      db.delete(githubTokens).where(eq(githubTokens.userId, userId)).run();
      return;
    }
    const sealed = vault.seal(`github-token:${userId}`, token);
    db.insert(githubTokens)
      .values({ userId, sealed })
      .onConflictDoUpdate({ target: githubTokens.userId, set: { sealed } })
      .run();
  }

  /** What asking a server with releases needs. */
  where(token: string | null): Where {
    return { ...this.fetchRules(), githubApi: this.parts.githubApi, token };
  }

  /** The token of a person counts for github.com alone. */
  private tokenFor(repo: Repo, userId: string | null): string | null {
    return repo.api === this.parts.githubApi ? this.tokenOf(userId) : null;
  }

  /** Adds a build from uploads, a link, a release or a web address. */
  async add(input: NewBuild, caller: UserCaller): Promise<BuildRow> {
    const { apps } = this.parts;
    // Said before anything is fetched.
    const given =
      input.app !== undefined
        ? apps.get(input.app, caller, "change")
        : input.name === undefined
          ? null
          : (this.appNamed(input.name, caller.id) ?? null);
    const to = {
      given,
      private: input.private,
      owner: caller.id,
      named: given ? undefined : input.name,
      version: input.version,
      ci: input.ci,
    };
    if (input.uploads) return this.addUploads(input.uploads, to);
    if (!limitsFor(caller.role, this.parts.settings).links) {
      throw new Problem(
        "forbidden",
        "Only admins can add apps from links here",
      );
    }
    const link = input.link ?? "";
    if (input.as === "web") return this.addWeb(readLink(link), to);
    const url = readAppLink(link);
    if (looksLikeRelease(url)) {
      // A server we can't ask is one link like any other.
      const found = await findLink(url, this.where(null)).catch(() => null);
      if (found) return this.addRelease(url, found, to);
    }
    const looked = await lookAt(url, this.fetchRules());
    if (looked.kind === "web") return this.addWeb(url, to);
    return this.addLink(url, looked, to);
  }

  private appNamed(name: string, owner: string): AppRow | undefined {
    return this.parts.db
      .select()
      .from(appTable)
      .where(
        and(
          eq(appTable.ownerId, owner),
          sql`lower(${appTable.name}) = lower(${name})`,
        ),
      )
      .orderBy(asc(appTable.createdAt))
      .get();
  }

  /** Finds the app a build belongs to or makes it, and adds the build. */
  private insert(
    app: NewApp,
    build: Pick<BuildRow, "version" | "notes" | "state" | "source" | "url">,
    files: NewFile[],
  ): { build: BuildRow; madeApp: boolean } {
    const { db } = this.parts;
    return atomic(db, () => {
      let row =
        app.given ??
        // A name that nothing has yet means a new app.
        (app.key === null || app.named !== undefined
          ? undefined
          : db
              .select()
              .from(appTable)
              .where(
                and(
                  eq(appTable.key, app.key),
                  eq(appTable.ownerId, app.owner ?? ""),
                ),
              )
              .get());
      const madeApp = !row;
      row ??= db
        .insert(appTable)
        .values({
          id: newId("p"),
          name: visible(app.named ?? app.name).slice(0, 100),
          ownerId: app.owner,
          private: app.private,
          key: app.key ?? "",
          lastNumber: 0,
          install: {},
          rules: {},
          createdAt: new Date().toISOString(),
        })
        .returning()
        .get();
      const number = row.lastNumber + 1;
      db.update(appTable)
        .set({ lastNumber: number })
        .where(eq(appTable.id, row.id))
        .run();
      const version = app.version ?? build.version;
      const made = db
        .insert(builds)
        .values({
          ...build,
          version: version === null ? null : visible(version).slice(0, 64),
          ci: app.ci ?? null,
          id: newId("b"),
          appId: row.id,
          number,
          chosen: {},
          byId: app.owner,
          createdAt: new Date().toISOString(),
        })
        .returning()
        .get();
      files.forEach((file, position) => {
        db.insert(buildFiles)
          .values({ ...file, id: newId("bf"), buildId: made.id, position })
          .run();
      });
      return { build: made, madeApp };
    });
  }

  private announce(build: BuildRow): BuildRow {
    this.parts.apps.publishBuild(build.id);
    this.parts.apps.publish(build.appId);
    return build;
  }

  private addWeb(url: URL, to: Omit<NewApp, "key" | "name">): BuildRow {
    const { build } = this.insert(
      {
        ...to,
        key: `web:${url.origin}${url.pathname}`,
        name: url.host,
      },
      {
        version: null,
        notes: "",
        state: "ready",
        source: { kind: "web", url: url.href, repo: null, tag: null },
        url: url.href,
      },
      [],
    );
    this.prune(build.appId);
    return this.announce(build);
  }

  private async addUploads(
    ids: string[],
    to: Omit<NewApp, "key" | "name"> & { owner: string },
  ): Promise<BuildRow> {
    const { uploads, store } = this.parts;
    const read = [];
    for (const id of new Set(ids)) {
      const file = uploads.complete(id, to.owner);
      store.assertFileSize(file.size);
      const sha256 = await sha256Of(file.path);
      const result = await readFile(file.path, file.name);
      const info = mergeInfo(file.name, result);
      read.push({ id, ...file, sha256, info, icon: result.found?.icon });
    }
    // Somebody else may have used the uploads while they were read.
    for (const { id } of read) uploads.complete(id, to.owner);
    const [first] = read;
    if (!first) throw new Problem("bad_request", "There is no file");
    const named = read.find(({ info }) => info.name !== null)?.info.name;
    const stem = appStem(first.name) ?? (named ? appStem(named) : null) ?? null;
    const version =
      read.find(({ info }) => info.version !== null)?.info.version ??
      versionOfName(first.name);
    for (const file of read) store.keep(file.path, file.sha256);
    const { build, madeApp } = this.insert(
      {
        ...to,
        key: stem && `file:${stem.toLowerCase()}`,
        name: named ?? stem ?? first.name,
      },
      {
        version,
        notes: "",
        state: "ready",
        source: { kind: "upload", url: null, repo: null, tag: null },
        url: null,
      },
      read.map(({ name, size, sha256, info }) => ({
        name,
        size,
        sha256,
        info,
        state: "ready",
      })),
    );
    for (const { id } of read) uploads.drop(id);
    const icon = read.find((file) => file.icon)?.icon;
    // A pull request does not give an app its face.
    if (icon && (madeApp || to.ci?.pullRequest == null)) {
      this.setIcon(build.appId, icon, madeApp);
    }
    this.prune(build.appId);
    return this.announce(build);
  }

  private addLink(
    url: URL,
    looked: Extract<Looked, { kind: "file" }>,
    to: Omit<NewApp, "key" | "name">,
  ): BuildRow {
    const { store } = this.parts;
    const name = nameOf(looked.answer);
    const size = lengthOf(looked.answer);
    try {
      store.assertFileSize(size ?? 0);
      store.assertRoom(size ?? 0);
    } catch (error) {
      looked.answer.body.destroy();
      throw error;
    }
    const stem = appStem(name);
    const { build, madeApp } = this.insert(
      {
        ...to,
        key: stem && `file:${stem.toLowerCase()}`,
        name: stem ?? url.host,
      },
      {
        version: versionOfName(name),
        notes: "",
        state: "fetching",
        source: { kind: "link", url: url.href, repo: null, tag: null },
        url: null,
      },
      [
        {
          name,
          size,
          url: url.href,
          state: "fetching",
          info: infoFromName(name),
        },
      ],
    );
    this.start(build.id, madeApp, looked, to.named);
    return this.announce(build);
  }

  private async addRelease(
    url: URL,
    link: FoundLink,
    to: Omit<NewApp, "key" | "name">,
  ): Promise<BuildRow> {
    const { repo, tag, asset } = link;
    const token = this.tokenFor(repo, to.owner);
    const provider = providers[repo.kind];
    const ask = this.where(token);
    const release = await provider.find(repo, tag, ask);
    const assets = installable(
      await provider.assets(repo, release, ask),
      asset,
    );
    if (assets.length === 0) {
      throw new Problem(
        "not_found",
        asset === null
          ? `The release ${release.tag} of ${repo.path} has no files to install`
          : `The release ${release.tag} of ${repo.path} has no file ${asset}`,
      );
    }
    return this.fromRelease(
      { repo, release, assets, token },
      to,
      url.href,
      asset !== null,
    );
  }

  /** Makes a build of a release, for the given app or the one of the repo. */
  fromRelease(
    { repo, release, assets, token }: ReleaseSource,
    to: Omit<NewApp, "key" | "name">,
    url: string,
    all = false,
  ): BuildRow {
    const { build, madeApp } = this.insert(
      {
        ...to,
        key: releaseKey(repo),
        name: repo.path.split("/").at(-1) ?? repo.path,
      },
      {
        version: release.tag.replace(/^v(?=\d)/, ""),
        notes: release.notes,
        state: "fetching",
        source: { kind: repo.kind, url, repo: repo.path, tag: release.tag },
        url: null,
      },
      releaseFiles(assets, token),
    );
    this.wantNeeded(build, all);
    this.start(build.id, madeApp, undefined, to.named);
    return this.announce(build);
  }

  /** Marks the files of a release that some system needs for download. */
  private wantNeeded(build: BuildRow, all: boolean): void {
    const { apps } = this.parts;
    const app = apps.find(build.appId);
    if (!app) return;
    const wanted = all
      ? null
      : new Set(apps.picks(app, build).map((pick) => pick.file));
    for (const file of apps.files(build.id)) {
      const needed = wanted === null || wanted.has(file.id);
      if (file.state === "remote" && needed) {
        this.writeFile(file.id, { state: "fetching" });
      }
    }
  }

  /**
   * Gives a build the files its release has now. Files that stayed the same are
   * not downloaded again. Only for a build no test used.
   */
  async replace(
    build: BuildRow,
    { release, assets, token }: ReleaseSource,
  ): Promise<void> {
    const { apps, db, store } = this.parts;
    this.cancel(build.id);
    await this.settled(build.id);
    const old = apps.files(build.id);
    const next = releaseFiles(assets, token);
    const same = (file: BuildFileRow, one: NewFile) =>
      file.url === one.url && file.version === one.version;
    const gone = old.filter((file) => !next.some((one) => same(file, one)));
    atomic(db, () => {
      for (const file of gone) {
        db.delete(buildFiles).where(eq(buildFiles.id, file.id)).run();
      }
      next.forEach((file, position) => {
        const kept = old.find((one) => same(one, file));
        if (kept) this.writeFile(kept.id, { position });
        else {
          db.insert(buildFiles)
            .values({ ...file, id: newId("bf"), buildId: build.id, position })
            .run();
        }
      });
      this.writeBuild(build.id, {
        notes: release.notes,
        state: "fetching",
        error: null,
      });
    });
    store.release(gone.map(({ sha256 }) => sha256));
    const now = apps.findBuild(build.id);
    if (!now) return;
    this.wantNeeded(now, false);
    // What was cancelled above has to start again.
    for (const file of apps.files(build.id)) {
      if (file.state === "failed") {
        this.writeFile(file.id, { state: "fetching", error: null });
      }
    }
    this.start(build.id, false);
    this.announce(now);
  }

  /** Gets one file of a build that was not downloaded. */
  want(file: BuildFileRow): void {
    if (file.state === "ready" || file.url === null) return;
    this.writeFile(file.id, { state: "fetching", error: null });
    this.writeBuild(file.buildId, { state: "fetching", error: null });
    if (!this.jobs.has(file.buildId)) this.start(file.buildId, false);
  }

  /** Remembers a pick for this build and as a rule for later ones. */
  choose(
    app: AppRow,
    build: BuildRow,
    system: string,
    fileId: string | null,
  ): void {
    const { db, apps } = this.parts;
    if (build.url !== null) {
      throw new Problem("bad_request", "A web build has no files");
    }
    const file = apps.files(build.id).find(({ id }) => id === fileId);
    if (fileId !== null && !file) {
      throw new Problem("not_found", "This build has no such file");
    }
    const chosen = { ...build.chosen };
    const rules = { ...app.rules };
    if (file) {
      chosen[system] = file.id;
      rules[system] = {
        pattern: patternOfName(file.name, build.version),
        since: build.number,
      };
    } else {
      delete chosen[system];
      delete rules[system];
    }
    atomic(db, () => {
      this.writeBuild(build.id, { chosen });
      db.update(appTable).set({ rules }).where(eq(appTable.id, app.id)).run();
    });
    if (file) this.want(file);
    apps.publishBuild(build.id);
    apps.publish(app.id);
  }

  private writeFile(id: string, change: Partial<BuildFileRow>) {
    this.parts.db
      .update(buildFiles)
      .set(change)
      .where(eq(buildFiles.id, id))
      .run();
  }

  private writeBuild(id: string, change: Partial<BuildRow>) {
    this.parts.db.update(builds).set(change).where(eq(builds.id, id)).run();
  }

  private setIcon(appId: string, icon: Icon, replace: boolean) {
    const app = this.parts.apps.find(appId);
    if (!app || (app.iconType !== null && !replace)) return;
    this.parts.db
      .update(appTable)
      .set({ icon: icon.data, iconType: icon.type })
      .where(eq(appTable.id, appId))
      .run();
  }

  private prune(appId: string) {
    const app = this.parts.apps.find(appId);
    if (app) this.parts.apps.prune(app);
  }

  private start(
    buildId: string,
    madeApp: boolean,
    opened?: Extract<Looked, { kind: "file" }>,
    named?: string,
  ) {
    const job: Job = {
      abort: new AbortController(),
      madeApp,
      named: named !== undefined,
      opened,
      done: Promise.resolve(),
    };
    this.jobs.set(buildId, job);
    job.done = this.run(buildId, job)
      .catch((error: unknown) => {
        log.error("a build could not be fetched", { build: buildId, error });
      })
      .finally(() => {
        job.opened?.answer.body.destroy();
        this.jobs.delete(buildId);
      });
  }

  /** Stops the downloads of a build, before it is deleted. */
  cancel(buildId: string): void {
    this.jobs.get(buildId)?.abort.abort();
  }

  /** Waits until a build has nothing left to fetch. For tests. */
  async settled(buildId: string): Promise<void> {
    await this.jobs.get(buildId)?.done;
  }

  private stopped(job: Job) {
    return this.closed || job.abort.signal.aborted;
  }

  private async run(buildId: string, job: Job) {
    const { apps } = this.parts;
    const tried = new Set<string>();
    for (let round = 0; round < MAX_ROUNDS; round++) {
      for (;;) {
        const next = apps
          .files(buildId)
          .find(({ id, state }) => state === "fetching" && !tried.has(id));
        if (!next) break;
        tried.add(next.id);
        await this.fetchFile(next, job);
        if (this.stopped(job)) return;
        apps.publishBuild(buildId);
      }
      // What was read may move a pick to a file that is not here yet.
      const build = apps.findBuild(buildId);
      const app = build && apps.find(build.appId);
      if (!build || !app || build.source.tag === null) break;
      const wanted = new Set(apps.picks(app, build).map((pick) => pick.file));
      const more = apps
        .files(buildId)
        .filter(({ id, state }) => state === "remote" && wanted.has(id));
      if (more.length === 0) break;
      for (const file of more) this.writeFile(file.id, { state: "fetching" });
    }
    this.finish(buildId, job);
  }

  private async fetchFile(file: BuildFileRow, job: Job) {
    const { apps, store } = this.parts;
    const opened = job.opened;
    job.opened = undefined;
    const part = store.partPath(newId("p"));
    let shown = 0;
    const show = (done: number, total: number | null) => {
      this.parts.apps.progress.set(file.buildId, { done, total });
      if (Date.now() - shown < PROGRESS_MS) return;
      shown = Date.now();
      apps.publishBuild(file.buildId);
    };
    try {
      const { answer, signal } = opened ?? (await this.open(file, job));
      const total = lengthOf(answer) ?? file.size;
      // Progress counts every file of the build.
      const others = apps.files(file.buildId).filter((f) => f.id !== file.id);
      const before = others
        .filter((f) => f.state === "ready")
        .reduce((sum, f) => sum + (f.size ?? 0), 0);
      const after = others
        .filter((f) => f.state === "fetching")
        .reduce((sum, f) => sum + (f.size ?? 0), 0);
      const all = total === null ? null : before + total + after;
      const saved = await save(
        answer,
        part,
        AbortSignal.any([signal, job.abort.signal]),
        (bytes) => {
          store.assertFileSize(bytes);
          store.reserve(file.id, bytes);
        },
        (bytes) => show(before + bytes, all),
      );
      const result = await readFile(part, file.name);
      if (this.stopped(job)) return;
      store.keep(part, saved.sha256);
      this.writeFile(file.id, {
        ...saved,
        state: "ready",
        error: null,
        info: mergeInfo(file.name, result),
      });
      const icon = result.found?.icon;
      const build = apps.findBuild(file.buildId);
      if (icon && build && (job.madeApp || build.ci?.pullRequest == null)) {
        this.setIcon(build.appId, icon, job.madeApp);
      }
    } catch (error) {
      if (!this.stopped(job)) {
        this.writeFile(file.id, { state: "failed", error: bodyOf(error) });
      }
    } finally {
      store.unreserve(file.id);
      // Gone already when it was kept.
      fs.rmSync(part, { force: true });
    }
  }

  private async open(file: BuildFileRow, job: Job) {
    const build = this.parts.apps.findBuild(file.buildId);
    const url = file.fetchUrl ?? file.url;
    if (!build || url === null) {
      throw new Problem("bad_request", "Nobody knows where this file is");
    }
    const signal = AbortSignal.any([
      job.abort.signal,
      AbortSignal.timeout(2 * 60 * 60_000),
    ]);
    const answer = await safeFetch(new URL(url), {
      ...this.fetchRules(),
      signal,
      headers: this.authFor(build, new URL(url)),
    });
    if (answer.status !== 200) {
      answer.body.destroy();
      throw new Problem("bad_request", `The download answers ${answer.status}`);
    }
    return { answer, signal };
  }

  /**
   * The headers a download of a release file needs. A token only goes to the
   * API of the server it is for.
   */
  private authFor(build: BuildRow, url: URL): Record<string, string> {
    const { db, vault, githubApi } = this.parts;
    const { kind } = build.source;
    if (kind === "upload" || kind === "link" || kind === "web") return {};
    const follow = db
      .select()
      .from(follows)
      .where(eq(follows.appId, build.appId))
      .get();
    const provider = providers[kind];
    const isAt = (api: string) =>
      url.origin === new URL(api).origin &&
      url.pathname.startsWith(new URL(api).pathname);
    if (follow?.token && follow.kind === kind) {
      const own = kind === "github" ? follow.api : follow.base;
      if (isAt(own)) {
        const token = vault.open(`follow-token:${build.appId}`, follow.token);
        return provider.downloadHeaders(token);
      }
    }
    if (kind === "github" && isAt(githubApi)) {
      return provider.downloadHeaders(this.tokenOf(build.byId));
    }
    return {};
  }

  /** Says how a build ended and names a new app after what was read. */
  private finish(buildId: string, job: Job) {
    const { apps, db } = this.parts;
    apps.progress.delete(buildId);
    const build = apps.findBuild(buildId);
    const app = build && apps.find(build.appId);
    if (!build || !app) return;
    const files = apps.files(buildId);
    const failed = files.find(({ state }) => state === "failed");
    const ready = files.some(({ state }) => state === "ready");
    const info = files.find((f) => f.state === "ready" && f.info.name)?.info;
    this.writeBuild(buildId, {
      state: failed && !ready ? "failed" : "ready",
      error: failed && !ready ? failed.error : null,
      version:
        build.version ??
        files.find(({ info }) => info.version !== null)?.info.version ??
        null,
    });
    if (job.madeApp && info?.name) {
      const stem = appStem(info.name);
      db.update(appTable)
        .set({
          name: job.named ? app.name : info.name.slice(0, 100),
          // A name like download.exe says nothing, then what is inside does.
          ...(app.key === "" && stem && { key: `file:${stem.toLowerCase()}` }),
        })
        .where(eq(appTable.id, app.id))
        .run();
    }
    this.prune(app.id);
    apps.publishBuild(buildId);
    apps.publish(app.id);
    this.news.emit("finished", buildId);
  }

  /** Goes on with what a restart cut off. */
  resume(): void {
    const rows = this.parts.db
      .select()
      .from(builds)
      .where(eq(builds.state, "fetching"))
      .all();
    for (const { id } of rows) this.start(id, false);
  }

  close(): void {
    this.closed = true;
    for (const { abort } of this.jobs.values()) abort.abort();
  }
}
