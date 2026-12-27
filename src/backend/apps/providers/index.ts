/** Which server a link is from, and what it names there. */
import { z } from "zod";
import { safeFetch } from "../../http/safe-fetch.ts";
import { github, parseGithubPath } from "./github.ts";
import { giteaProvider } from "./gitea.ts";
import { gitlab, parseGitlabPath } from "./gitlab.ts";
import type {
  Ask,
  Provider,
  ProviderKind,
  ReleaseLink,
  Repo,
} from "./types.ts";

export * from "./types.ts";
export { RateLimited } from "./http.ts";

export const providers: Record<ProviderKind, Provider> = {
  github,
  gitlab,
  gitea: giteaProvider("gitea"),
  forgejo: giteaProvider("forgejo"),
};

export type FoundLink = ReleaseLink & { repo: Repo };

/** The servers that need no asking. */
const KNOWN: Record<string, ProviderKind> = {
  "github.com": "github",
  "www.github.com": "github",
  "gitlab.com": "gitlab",
  "codeberg.org": "forgejo",
  "gitea.com": "gitea",
};

const apiPaths: Record<ProviderKind, string> = {
  github: "/api/v3",
  gitlab: "/api/v4",
  gitea: "/api/v1",
  forgejo: "/api/v1",
};

export interface Where extends Ask {
  /** Where github.com is asked. */
  githubApi: string;
}

/** What a link names on a server of this kind that is at `base`. */
function linkOn(
  kind: ProviderKind,
  base: string,
  url: URL,
  where: Where,
): FoundLink | null {
  const prefix = new URL(base).pathname.replace(/\/$/, "");
  const parts = url.pathname.slice(prefix.length).split("/").filter(Boolean);
  const found =
    kind === "gitlab" ? parseGitlabPath(parts) : parseGithubPath(parts);
  if (!found) return null;
  const { path, tag, asset } = found;
  const isDotCom = KNOWN[new URL(base).host] === "github";
  const api = isDotCom ? where.githubApi : `${base}${apiPaths[kind]}`;
  return { repo: { kind, base, api, path }, tag, asset };
}

const Version = z.object({ version: z.string().max(200) });

/** Asks a server what it is, by the version route of each kind. */
async function kindAt(
  base: string,
  where: Where,
): Promise<ProviderKind | null> {
  const probe = async (path: string, headers: Record<string, string>) => {
    const answer = await safeFetch(new URL(`${base}${path}`), {
      allow: where.allow,
      own: where.own,
      ...(where.resolve && { resolve: where.resolve }),
      signal: AbortSignal.timeout(15_000),
      headers,
    });
    const chunks: Buffer[] = [];
    let bytes = 0;
    for await (const chunk of answer.body) {
      bytes += (chunk as Buffer).length;
      if (bytes > 65_536) {
        answer.body.destroy();
        break;
      }
      chunks.push(chunk as Buffer);
    }
    let json: unknown = null;
    try {
      json = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      // Not an API then.
    }
    return { status: answer.status, headers: answer.headers, json };
  };
  // A private server only answers with the token.
  const tries: Record<string, string>[] = where.token
    ? [{}, { Authorization: `Bearer ${where.token}` }]
    : [{}];
  for (const headers of tries) {
    const gitea = await probe("/api/v1/version", headers);
    const version = Version.safeParse(gitea.json);
    if (gitea.status === 200 && version.success) {
      return /forgejo|\+gitea/i.test(version.data.version)
        ? "forgejo"
        : "gitea";
    }
    const lab = await probe("/api/v4/version", headers);
    const refused = z
      .object({ message: z.literal("401 Unauthorized") })
      .safeParse(lab.json);
    if (
      (lab.status === 200 && Version.safeParse(lab.json).success) ||
      (lab.status === 401 && refused.success)
    ) {
      return "gitlab";
    }
    const hub = await probe("/api/v3/meta", headers);
    const meta = z.object({ installed_version: z.string() });
    if (
      hub.headers["x-github-enterprise-version"] !== undefined ||
      (hub.status === 200 && meta.safeParse(hub.json).success)
    ) {
      return "github";
    }
  }
  return null;
}

/**
 * The repo and release a link names, or null when it is from no server with
 * releases. Servers we don't know are asked what they are.
 */
export async function findLink(
  url: URL,
  where: Where,
): Promise<FoundLink | null> {
  const known = KNOWN[url.host];
  if (known) return linkOn(known, url.origin, url, where);
  const [first, ...rest] = url.pathname.split("/").filter(Boolean);
  if (first === undefined || rest.length === 0) return null;
  // A server can be in a folder, like example.com/git/owner/name.
  const bases = [url.origin];
  if (rest.length >= 2 && rest[0] !== "releases") {
    bases.push(`${url.origin}/${first}`);
  }
  for (const base of bases) {
    const kind = await kindAt(base, where);
    if (kind) return linkOn(kind, base, url, where);
  }
  return null;
}

/** Whether a link to a server we don't know looks like a release. */
export function looksLikeRelease(url: URL): boolean {
  return Boolean(KNOWN[url.host]) || /\/releases(\/|$)/.test(url.pathname);
}
