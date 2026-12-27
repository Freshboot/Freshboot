/**
 * What every place that has releases can do: GitHub, GitLab, Gitea and Forgejo.
 */
import type { FetchRules } from "../../http/safe-fetch.ts";

export type ProviderKind = "github" | "gitlab" | "gitea" | "forgejo";

export const providerNames: Record<ProviderKind, string> = {
  github: "GitHub",
  gitlab: "GitLab",
  gitea: "Gitea",
  forgejo: "Forgejo",
};

/** One repo on one server. */
export interface Repo {
  kind: ProviderKind;
  /** Where people see the server, like https://gitlab.com */
  base: string;
  /** Where its API is, like https://gitlab.com/api/v4 */
  api: string;
  /** Like owner/name. On GitLab there can be more parts. */
  path: string;
}

/** What a link names inside a repo. */
export interface ReleaseLink {
  /** Null means the latest release. */
  tag: string | null;
  /** One file of a release. */
  asset: string | null;
}

export interface Asset {
  name: string;
  /** Null when the server does not say. */
  size: number | null;
  /** Where a browser downloads it. */
  url: string;
  /** Where it is downloaded with a token. */
  apiUrl: string;
  /** Changes when the content changes. */
  version: string;
  /** When it got there, when the server says. */
  at: string | null;
  /** It is still on its way to the server. */
  uploading: boolean;
}

export interface Release {
  tag: string;
  notes: string;
  /** Null when the server has no such mark. */
  prerelease: boolean | null;
  publishedAt: string | null;
  assets: Asset[];
}

export interface Ask extends FetchRules {
  token: string | null;
}

interface Listing {
  releases: Release[];
  /** Send it next time, to be told when nothing changed. */
  validator: string | null;
  /** The path the repo has now, when it was renamed or moved. */
  movedTo: string | null;
  /** The server says to leave it alone until then. */
  pauseUntil: number | null;
}

export interface Provider {
  /** Newest first, without drafts. Null when nothing changed since then. */
  list(repo: Repo, ask: Ask, validator: string | null): Promise<Listing | null>;
  /** One release, or the latest one for a null tag. */
  find(repo: Repo, tag: string | null, ask: Ask): Promise<Release>;
  /** Every file of a release, also those the list does not have. */
  assets(repo: Repo, release: Release, ask: Ask): Promise<Asset[]>;
  /** For a download from the API address of the repo. */
  downloadHeaders(token: string | null): Record<string, string>;
}
