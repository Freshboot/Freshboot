/** GitHub and GitHub Enterprise. */
import { z } from "zod";
import { Problem } from "../../http/errors.ts";
import { askApi, decode, failed, Notes, read, WebUrl, When } from "./http.ts";
import type { Ask, Provider, Release, ReleaseLink, Repo } from "./types.ts";

const NAME = /^[A-Za-z0-9_.-]{1,100}$/;

/**
 * The parts of a path after the host: a repo or a release of it. Other links,
 * like to a file in a repo, give null and are fetched like any link. Gitea and
 * Forgejo write their links the same way.
 */
export function parseGithubPath(
  parts: string[],
): (ReleaseLink & { path: string }) | null {
  const [owner, name, ...rest] = parts;
  const repo = name?.replace(/\.git$/, "");
  if (!owner || !repo || !NAME.test(owner) || !NAME.test(repo)) return null;
  const link = { path: `${owner}/${repo}`, tag: null, asset: null };
  const [releases, kind, ...more] = rest;
  if (releases === undefined) return link;
  if (releases !== "releases") return null;
  if (kind === undefined || (kind === "latest" && more.length === 0)) {
    return link;
  }
  if (kind === "tag" && more.length > 0) {
    return { ...link, tag: more.map(decode).join("/") };
  }
  if (kind === "download" && more.length >= 2) {
    return {
      ...link,
      tag: more.slice(0, -1).map(decode).join("/"),
      asset: decode(more.at(-1) ?? ""),
    };
  }
  // releases/latest/download/name
  if (kind === "latest" && more[0] === "download" && more.length === 2) {
    return { ...link, asset: decode(more[1] ?? "") };
  }
  return null;
}

const GithubRelease = z.object({
  tag_name: z.string().min(1).max(200),
  draft: z.boolean().default(false),
  prerelease: z.boolean().default(false),
  body: Notes,
  published_at: When,
  html_url: z.string().max(2000).optional(),
  assets: z
    .array(
      z.object({
        id: z.union([z.int(), z.string()]).optional(),
        name: z.string().max(255),
        size: z.int().min(0),
        url: WebUrl,
        browser_download_url: WebUrl,
        state: z.string().max(40).optional(),
        digest: z.string().max(200).nullish(),
        updated_at: When,
      }),
    )
    .max(1000),
});
type GithubRelease = z.infer<typeof GithubRelease>;

const toRelease = (release: GithubRelease): Release => ({
  tag: release.tag_name,
  notes: release.body,
  prerelease: release.prerelease,
  publishedAt: release.published_at,
  assets: release.assets.map((asset) => ({
    name: asset.name,
    size: asset.size,
    url: asset.browser_download_url,
    apiUrl: asset.url,
    version: asset.digest ?? `${asset.id ?? asset.url}:${asset.size}`,
    at: asset.updated_at,
    uploading: asset.state !== undefined && asset.state !== "uploaded",
  })),
});

const headers = (token: string | null): Record<string, string> => ({
  Accept: "application/vnd.github+json",
  "X-GitHub-Api-Version": "2022-11-28",
  ...(token && { Authorization: `Bearer ${token}` }),
});

/** The path in a link to a release page, after a rename it differs. */
function movedTo(repo: Repo, page: string | undefined): string | null {
  const match = /^https?:\/\/[^/]+\/([^/]+\/[^/]+)\/releases\//.exec(
    page ?? "",
  );
  const path = match?.[1];
  return path && parseGithubPath(path.split("/")) && path !== repo.path
    ? path
    : null;
}

const releasesOf = (repo: Repo) => `${repo.api}/repos/${repo.path}/releases`;

export const github: Provider = {
  async list(repo, ask, validator) {
    const url = `${releasesOf(repo)}?per_page=20`;
    const answer = await askApi(
      "github",
      url,
      ask,
      headers(ask.token),
      validator,
    );
    if (answer.status === 304) return null;
    if (answer.status !== 200) throw failed("github", answer.status);
    const all = read("github", z.array(GithubRelease), answer.json);
    const redirected = answer.url.href !== new URL(url).href;
    return {
      releases: all.filter(({ draft }) => !draft).map(toRelease),
      validator: answer.validator,
      movedTo: redirected ? movedTo(repo, all[0]?.html_url) : null,
      pauseUntil: answer.pauseUntil,
    };
  },

  async find(repo: Repo, tag: string | null, ask: Ask) {
    const base = releasesOf(repo);
    const get = (url: string) => askApi("github", url, ask, headers(ask.token));
    let answer = await get(
      tag === null
        ? `${base}/latest`
        : `${base}/tags/${encodeURIComponent(tag)}`,
    );
    if (answer.status === 404 && tag === null) {
      // "latest" skips prereleases, a repo can have only those.
      const all = await get(`${base}?per_page=20`);
      if (all.status === 200) {
        const first = read("github", z.array(GithubRelease), all.json).find(
          (release) => !release.draft,
        );
        if (first) return toRelease(first);
        throw new Problem("not_found", `${repo.path} has no releases`);
      }
      answer = all;
    }
    if (answer.status !== 200) throw failed("github", answer.status);
    return toRelease(read("github", GithubRelease, answer.json));
  },

  assets: (_repo, release) => Promise.resolve(release.assets),

  downloadHeaders: (token) => ({
    Accept: "application/octet-stream",
    ...(token && { Authorization: `Bearer ${token}` }),
  }),
};
