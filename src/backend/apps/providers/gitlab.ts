/** gitlab.com and GitLab on own servers. */
import { z } from "zod";
import { Problem } from "../../http/errors.ts";
import { askApi, decode, failed, Notes, read, WebUrl, When } from "./http.ts";
import type {
  Asset,
  Ask,
  Provider,
  Release,
  ReleaseLink,
  Repo,
} from "./types.ts";

const PART = /^[A-Za-z0-9_.-]{1,255}$/;

/** The parts of a path after the server: group/project and what is in it. */
export function parseGitlabPath(
  parts: string[],
): (ReleaseLink & { path: string }) | null {
  const dash = parts.indexOf("-");
  const project = (dash < 0 ? parts : parts.slice(0, dash)).map(
    (part, i, all) =>
      i === all.length - 1 ? part.replace(/\.git$/, "") : part,
  );
  if (project.length < 2 || !project.every((part) => PART.test(part))) {
    return null;
  }
  const link = { path: project.join("/"), tag: null, asset: null };
  if (dash < 0) return link;
  const [releases, tag, what, ...file] = parts.slice(dash + 1);
  if (releases !== "releases") return null;
  if (tag === undefined || (tag === "permalink" && what === "latest")) {
    return link;
  }
  if (what === undefined) return { ...link, tag: decode(tag) };
  if (what === "downloads" && file.length > 0) {
    return { ...link, tag: decode(tag), asset: decode(file.at(-1) ?? "") };
  }
  return null;
}

const GitlabRelease = z.object({
  tag_name: z.string().min(1).max(200),
  description: Notes,
  released_at: When,
  upcoming_release: z.boolean().default(false),
  _links: z.object({ self: z.string().max(2000).optional() }).optional(),
  assets: z.object({
    links: z
      .array(
        z.object({
          name: z.string().max(500),
          url: WebUrl,
          link_type: z.string().max(40).optional(),
        }),
      )
      .max(1000)
      .default([]),
  }),
});
type GitlabRelease = z.infer<typeof GitlabRelease>;

/** A link can be called "Windows installer", then its address names the file. */
function fileName(name: string, url: string): string {
  if (/\.[A-Za-z0-9]{2,8}$/.test(name)) return name;
  const last = decode(new URL(url).pathname.split("/").at(-1) ?? "");
  return /\.[A-Za-z0-9]{2,8}$/.test(last) ? last.slice(-255) : name;
}

const toRelease = (release: GitlabRelease): Release => ({
  tag: release.tag_name,
  notes: release.description,
  // GitLab has no such mark.
  prerelease: null,
  publishedAt: release.released_at,
  assets: release.assets.links
    .filter(({ link_type }) => !["image", "runbook"].includes(link_type ?? ""))
    .map(({ name, url }) => ({
      name: fileName(name, url),
      size: null,
      url,
      apiUrl: url,
      version: url,
      at: null,
      uploading: false,
    })),
});

const headers = (token: string | null): Record<string, string> => ({
  Accept: "application/json",
  ...(token && { Authorization: `Bearer ${token}` }),
});

const projectOf = (repo: Repo) =>
  `${repo.api}/projects/${encodeURIComponent(repo.path)}`;

function movedTo(repo: Repo, self: string | undefined): string | null {
  if (!self?.includes("/-/releases/")) return null;
  let path: string;
  try {
    path = new URL(self).pathname.split("/-/releases/")[0] ?? "";
  } catch {
    return null;
  }
  const prefix = new URL(repo.base).pathname.replace(/\/$/, "");
  path = path.slice(prefix.length + 1);
  return parseGitlabPath(path.split("/")) && path !== repo.path ? path : null;
}

const Package = z.object({
  id: z.int(),
  name: z.string().max(255),
  version: z.string().max(255),
});
const PackageFile = z.object({
  id: z.int(),
  file_name: z.string().max(255),
  size: z.coerce.number().int().min(0),
  file_sha256: z.string().max(100).nullish(),
  created_at: When,
});

/** The files of generic packages that have the version of the release. */
async function packageFiles(
  repo: Repo,
  tag: string,
  ask: Ask,
): Promise<Asset[]> {
  const project = projectOf(repo);
  const get = async <T>(url: string, type: z.ZodType<T>): Promise<T[]> => {
    const answer = await askApi("gitlab", url, ask, headers(ask.token));
    // A project can have packages turned off or only for its members.
    if ([403, 404].includes(answer.status)) return [];
    if (answer.status !== 200) throw failed("gitlab", answer.status);
    return read("gitlab", z.array(type), answer.json);
  };
  const found = new Map<string, Asset>();
  for (const version of new Set([tag, tag.replace(/^v(?=\d)/, "")])) {
    const packages = await get(
      `${project}/packages?package_type=generic&per_page=5&package_version=${encodeURIComponent(version)}`,
      Package,
    );
    for (const one of packages.slice(0, 5)) {
      if (one.version !== version) continue;
      const files = await get(
        `${project}/packages/${one.id}/package_files?per_page=100`,
        PackageFile,
      );
      // A file uploaded twice is there twice, the newer one counts.
      for (const file of files.sort((a, b) => a.id - b.id)) {
        const url = `${project}/packages/generic/${encodeURIComponent(one.name)}/${encodeURIComponent(one.version)}/${encodeURIComponent(file.file_name)}`;
        found.set(file.file_name, {
          name: file.file_name,
          size: file.size,
          url,
          apiUrl: url,
          version: file.file_sha256 ?? String(file.id),
          at: file.created_at,
          uploading: false,
        });
      }
    }
  }
  return [...found.values()];
}

export const gitlab: Provider = {
  async list(repo, ask, validator) {
    const url = `${projectOf(repo)}/releases?per_page=20`;
    const answer = await askApi(
      "gitlab",
      url,
      ask,
      headers(ask.token),
      validator,
    );
    if (answer.status === 304) return null;
    if (answer.status !== 200) throw failed("gitlab", answer.status);
    const all = read("gitlab", z.array(GitlabRelease), answer.json);
    const redirected = answer.url.href !== new URL(url).href;
    return {
      releases: all
        .filter(({ upcoming_release }) => !upcoming_release)
        .map(toRelease),
      validator: answer.validator,
      movedTo: redirected ? movedTo(repo, all[0]?._links?.self) : null,
      pauseUntil: answer.pauseUntil,
    };
  },

  async find(repo, tag, ask) {
    const releases = `${projectOf(repo)}/releases`;
    const url =
      tag === null
        ? `${releases}?per_page=1`
        : `${releases}/${encodeURIComponent(tag)}`;
    const answer = await askApi("gitlab", url, ask, headers(ask.token));
    if (answer.status !== 200) throw failed("gitlab", answer.status);
    if (tag !== null) {
      return toRelease(read("gitlab", GitlabRelease, answer.json));
    }
    const [latest] = read("gitlab", z.array(GitlabRelease), answer.json);
    if (!latest) {
      throw new Problem("not_found", `${repo.path} has no releases`);
    }
    return toRelease(latest);
  },

  async assets(repo, release, ask) {
    const files = await packageFiles(repo, release.tag, ask);
    const linked = new Set(release.assets.map(({ name }) => name));
    return [
      ...release.assets,
      ...files.filter(({ name }) => !linked.has(name)),
    ];
  },

  downloadHeaders: (token): Record<string, string> =>
    token ? { Authorization: `Bearer ${token}` } : {},
};
