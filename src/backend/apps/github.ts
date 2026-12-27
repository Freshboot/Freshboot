/** GitHub links: which release they mean and what it has. */
import { z } from "zod";
import { Problem } from "../http/errors.ts";
import { safeFetch, type FetchOptions } from "../http/safe-fetch.ts";

export interface GithubLink {
  owner: string;
  repo: string;
  /** Null means the latest release. */
  tag: string | null;
  /** One file of a release. */
  asset: string | null;
}

const NAME = /^[A-Za-z0-9_.-]{1,100}$/;

const decode = (part: string) => {
  try {
    return decodeURIComponent(part);
  } catch {
    return part;
  }
};

/**
 * A link to a repo or a release of it. Other links to GitHub, like to a file in
 * a repo, give null and are fetched like any link.
 */
export function parseGithubLink(url: URL): GithubLink | null {
  if (!["github.com", "www.github.com"].includes(url.hostname)) return null;
  const [owner, name, ...rest] = url.pathname.split("/").filter(Boolean);
  const repo = name?.replace(/\.git$/, "");
  if (!owner || !repo || !NAME.test(owner) || !NAME.test(repo)) return null;
  const link = { owner, repo, tag: null, asset: null };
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

const Release = z.object({
  tag_name: z.string().max(200),
  draft: z.boolean().default(false),
  body: z.string().nullish(),
  assets: z
    .array(
      z.object({
        name: z.string().max(255),
        size: z.int().min(0),
        url: z.url({ protocol: /^https?$/ }),
        browser_download_url: z.url({ protocol: /^https?$/ }),
      }),
    )
    .max(1000),
});
export type Release = z.infer<typeof Release>;

export interface GithubApi extends FetchOptions {
  /** Like https://api.github.com */
  api: string;
  token: string | null;
}

const MAX_ANSWER = 8 * 1024 * 1024;

async function ask(path: string, options: GithubApi) {
  const answer = await safeFetch(new URL(`${options.api}${path}`), {
    ...options,
    signal: AbortSignal.timeout(30_000),
    headers: {
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      ...(options.token && { Authorization: `Bearer ${options.token}` }),
    },
  });
  const { status, headers, body } = answer;
  if (status === 401) {
    body.destroy();
    throw new Problem("bad_request", "GitHub did not take your token");
  }
  if (
    status === 429 ||
    (status === 403 && headers["retry-after"]) ||
    (status === 403 && headers["x-ratelimit-remaining"] === "0")
  ) {
    body.destroy();
    throw new Problem(
      "too_many_requests",
      options.token
        ? "GitHub says to wait a while"
        : "GitHub says to wait a while. A token in your account raises the limit",
    );
  }
  if (status !== 200) {
    body.destroy();
    return { status, json: null };
  }
  const parts: Buffer[] = [];
  let bytes = 0;
  try {
    for await (const part of body) {
      bytes += (part as Buffer).length;
      if (bytes > MAX_ANSWER) throw new Error("too long");
      parts.push(part as Buffer);
    }
    return {
      status,
      json: JSON.parse(Buffer.concat(parts).toString("utf8")) as unknown,
    };
  } catch {
    body.destroy();
    throw new Problem("bad_request", "GitHub gave an answer we can't read");
  }
}

const read = <T>(type: z.ZodType<T>, json: unknown): T => {
  const parsed = type.safeParse(json);
  if (!parsed.success) {
    throw new Problem("bad_request", "GitHub gave an answer we can't read");
  }
  return parsed.data;
};

export async function findRelease(
  { owner, repo, tag }: GithubLink,
  options: GithubApi,
): Promise<Release> {
  const base = `/repos/${owner}/${repo}/releases`;
  let answer = await ask(
    tag === null ? `${base}/latest` : `${base}/tags/${encodeURIComponent(tag)}`,
    options,
  );
  if (answer.status === 404 && tag === null) {
    // "latest" skips prereleases, a repo can have only those.
    const all = await ask(`${base}?per_page=20`, options);
    if (all.status === 200) {
      const first = read(z.array(Release), all.json).find((r) => !r.draft);
      if (first) return first;
      throw new Problem("not_found", `${owner}/${repo} has no releases`);
    }
    answer = all;
  }
  if (answer.status === 404) {
    throw new Problem(
      "not_found",
      `GitHub has no such repo or release. For a private repo, save a token in your account`,
    );
  }
  if (answer.status !== 200) {
    throw new Problem("bad_request", `GitHub answers ${answer.status}`);
  }
  return read(Release, answer.json);
}
