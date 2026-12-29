/** Downloads the files of builds, reads them and says how each build ended. */
import { EventEmitter } from "node:events";
import fs from "node:fs";
import { eq } from "drizzle-orm";
import type { ErrorBody } from "../../types/common.ts";
import { newId } from "../crypto/tokens.ts";
import type { Vault } from "../crypto/vault.ts";
import type { Db } from "../db/database.ts";
import { follows } from "../follow/tables.ts";
import { Problem } from "../http/errors.ts";
import { safeFetch, type FetchRules } from "../http/safe-fetch.ts";
import { log } from "../log.ts";
import type { NetworkRules } from "../machines/network.ts";
import type { Settings } from "../settings/settings.ts";
import type { Apps } from "./apps.ts";
import { appStem, infoFromName } from "./classify.ts";
import { lengthOf, save, type Looked } from "./download.ts";
import type { GithubTokens } from "./github-tokens.ts";
import { providers } from "./providers/index.ts";
import { readFile, type Icon, type ReadResult } from "./read/index.ts";
import type { AppStore } from "./store.ts";
import {
  apps as appTable,
  buildFiles,
  builds,
  type BuildFileRow,
  type BuildRow,
} from "./tables.ts";

/** Downloads can show more files to fetch, but not for ever. */
const MAX_ROUNDS = 3;
const PROGRESS_MS = 500;

export interface FetchParts {
  db: Db;
  apps: Apps;
  store: AppStore;
  settings: Settings;
  network: NetworkRules;
  vault: Vault;
  tokens: GithubTokens;
  /** Like https://api.github.com */
  githubApi: string;
}

/** What the server may reach when it fetches a link. */
export const fetchRules = ({
  settings,
  network,
}: Pick<FetchParts, "settings" | "network">): FetchRules => ({
  allow: settings.get("links.allow"),
  own: network.own(),
});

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

/** What the content says, filled up with what the name says. */
export function mergeInfo(name: string, { found, failed }: ReadResult) {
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

export class Fetching {
  /** A build has nothing left to fetch. */
  readonly news = new EventEmitter<{ finished: [buildId: string] }>();
  private readonly parts: FetchParts;
  private readonly jobs = new Map<string, Job>();
  private closed = false;

  constructor(parts: FetchParts) {
    this.parts = parts;
  }

  isBusy(buildId: string): boolean {
    return this.jobs.has(buildId);
  }

  writeFile(id: string, change: Partial<BuildFileRow>) {
    this.parts.db
      .update(buildFiles)
      .set(change)
      .where(eq(buildFiles.id, id))
      .run();
  }

  writeBuild(id: string, change: Partial<BuildRow>) {
    this.parts.db.update(builds).set(change).where(eq(builds.id, id)).run();
  }

  setIcon(appId: string, icon: Icon, replace: boolean) {
    const app = this.parts.apps.find(appId);
    if (!app || (app.iconType !== null && !replace)) return;
    this.parts.db
      .update(appTable)
      .set({ icon: icon.data, iconType: icon.type })
      .where(eq(appTable.id, appId))
      .run();
  }

  start(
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
      ...fetchRules(this.parts),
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
      return provider.downloadHeaders(this.parts.tokens.of(build.byId));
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
    const now = apps.find(app.id);
    if (now) apps.prune(now);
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
