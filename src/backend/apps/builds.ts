/** Making builds from what a person typed or dropped. */
import { and, asc, eq, sql } from "drizzle-orm";
import type { BuildCi, FileInfo, NewBuild } from "../../types/apps.ts";
import type { UserCaller } from "../auth/caller.ts";
import { newId } from "../crypto/tokens.ts";
import { atomic } from "../db/database.ts";
import { Problem } from "../http/errors.ts";
import { readAppLink, readLink } from "../http/safe-fetch.ts";
import {
  appStem,
  infoFromName,
  isBeside,
  patternOfName,
  versionOfName,
} from "./classify.ts";
import { lengthOf, lookAt, nameOf, safeName, type Looked } from "./download.ts";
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
import { readFile } from "./read/index.ts";
import { sha256Of } from "./store.ts";
import {
  apps as appTable,
  buildFiles,
  builds,
  type AppRow,
  type BuildFileRow,
  type BuildRow,
} from "./tables.ts";
import {
  fetchRules,
  Fetching,
  mergeInfo,
  type FetchParts,
} from "./fetching.ts";
import { GithubTokens } from "./github-tokens.ts";
import type { AppUploads } from "./uploads.ts";
import { limitsFor } from "../auth/limits.ts";

const MAX_ASSETS = 200;

interface Parts extends Omit<FetchParts, "tokens"> {
  uploads: AppUploads;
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
  readonly tokens: GithubTokens;
  readonly fetching: Fetching;
  private readonly parts: Parts;

  constructor(parts: Parts) {
    this.parts = parts;
    this.tokens = new GithubTokens(parts.db, parts.vault);
    this.fetching = new Fetching({ ...parts, tokens: this.tokens });
  }

  /** What asking a server with releases needs. */
  where(token: string | null): Where {
    return {
      ...fetchRules(this.parts),
      githubApi: this.parts.githubApi,
      token,
    };
  }

  /** The token of a person counts for github.com alone. */
  private tokenFor(repo: Repo, userId: string | null): string | null {
    return repo.api === this.parts.githubApi ? this.tokens.of(userId) : null;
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
    const looked = await lookAt(url, fetchRules(this.parts));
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
      this.fetching.setIcon(build.appId, icon, madeApp);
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
    this.fetching.start(build.id, madeApp, looked, to.named);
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
    this.fetching.start(build.id, madeApp, undefined, to.named);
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
        this.fetching.writeFile(file.id, { state: "fetching" });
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
    this.fetching.cancel(build.id);
    await this.fetching.settled(build.id);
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
        if (kept) this.fetching.writeFile(kept.id, { position });
        else {
          db.insert(buildFiles)
            .values({ ...file, id: newId("bf"), buildId: build.id, position })
            .run();
        }
      });
      this.fetching.writeBuild(build.id, {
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
        this.fetching.writeFile(file.id, { state: "fetching", error: null });
      }
    }
    this.fetching.start(build.id, false);
    this.announce(now);
  }

  /** Gets one file of a build that was not downloaded. */
  want(file: BuildFileRow): void {
    if (file.state === "ready" || file.url === null) return;
    this.fetching.writeFile(file.id, { state: "fetching", error: null });
    this.fetching.writeBuild(file.buildId, { state: "fetching", error: null });
    if (!this.fetching.isBusy(file.buildId))
      this.fetching.start(file.buildId, false);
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
      this.fetching.writeBuild(build.id, { chosen });
      db.update(appTable).set({ rules }).where(eq(appTable.id, app.id)).run();
    });
    if (file) this.want(file);
    apps.publishBuild(build.id);
    apps.publish(app.id);
  }

  private prune(appId: string) {
    const app = this.parts.apps.find(appId);
    if (app) this.parts.apps.prune(app);
  }
}
