/** Gitea and Forgejo, also Codeberg. Their APIs are the same here. */
import { z } from "zod";
import { Problem } from "../../http/errors.ts";
import { askApi, failed, Notes, read, WebUrl, When } from "./http.ts";
import type { Provider, ProviderKind, Release, Repo } from "./types.ts";

const GiteaRelease = z.object({
  tag_name: z.string().min(1).max(200),
  draft: z.boolean().default(false),
  prerelease: z.boolean().default(false),
  body: Notes,
  published_at: When,
  html_url: z.string().max(2000).optional(),
  assets: z
    .array(
      z.object({
        id: z.int().optional(),
        uuid: z.string().max(100).optional(),
        name: z.string().max(255),
        size: z.int().min(0),
        browser_download_url: WebUrl,
        created_at: When,
      }),
    )
    .max(1000)
    .nullish(),
});
type GiteaRelease = z.infer<typeof GiteaRelease>;

const toRelease = (release: GiteaRelease): Release => ({
  tag: release.tag_name,
  notes: release.body,
  prerelease: release.prerelease,
  publishedAt: release.published_at,
  assets: (release.assets ?? []).map((asset) => ({
    name: asset.name,
    size: asset.size,
    url: asset.browser_download_url,
    apiUrl: asset.browser_download_url,
    version: asset.uuid ?? `${asset.id ?? ""}:${asset.size}`,
    at: asset.created_at,
    uploading: false,
  })),
});

const headers = (token: string | null): Record<string, string> => ({
  Accept: "application/json",
  ...(token && { Authorization: `token ${token}` }),
});

const releasesOf = (repo: Repo) => `${repo.api}/repos/${repo.path}/releases`;

function movedTo(repo: Repo, page: string | undefined): string | null {
  const match = /\/([\w.-]+\/[\w.-]+)\/releases\/tag\//.exec(page ?? "");
  const path = match?.[1];
  return path && path !== repo.path ? path : null;
}

export function giteaProvider(kind: ProviderKind): Provider {
  return {
    async list(repo, ask, validator) {
      const url = `${releasesOf(repo)}?limit=20`;
      const answer = await askApi(
        kind,
        url,
        ask,
        headers(ask.token),
        validator,
      );
      if (answer.status === 304) return null;
      if (answer.status !== 200) throw failed(kind, answer.status);
      const all = read(kind, z.array(GiteaRelease), answer.json);
      const redirected = answer.url.href !== new URL(url).href;
      return {
        releases: all.filter(({ draft }) => !draft).map(toRelease),
        validator: answer.validator,
        movedTo: redirected ? movedTo(repo, all[0]?.html_url) : null,
        pauseUntil: answer.pauseUntil,
      };
    },

    async find(repo, tag, ask) {
      const base = releasesOf(repo);
      const get = (url: string) => askApi(kind, url, ask, headers(ask.token));
      if (tag !== null) {
        const one = await get(`${base}/tags/${encodeURIComponent(tag)}`);
        if (one.status !== 200) throw failed(kind, one.status);
        return toRelease(read(kind, GiteaRelease, one.json));
      }
      const all = await get(`${base}?limit=20`);
      if (all.status !== 200) throw failed(kind, all.status);
      const list = read(kind, z.array(GiteaRelease), all.json).filter(
        ({ draft }) => !draft,
      );
      const latest = list.find(({ prerelease }) => !prerelease) ?? list[0];
      if (!latest) {
        throw new Problem("not_found", `${repo.path} has no releases`);
      }
      return toRelease(latest);
    },

    assets: (_repo, release) => Promise.resolve(release.assets),

    downloadHeaders: (token): Record<string, string> =>
      token ? { Authorization: `token ${token}` } : {},
  };
}
