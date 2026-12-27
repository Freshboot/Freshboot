import { describe, expect, test } from "vitest";
import { findLink, providers } from "../../apps/providers/index.ts";
import { installable } from "../../apps/builds.ts";

/**
 * Asks the real servers about a small public repo each. Kept out of normal runs
 * and CI, since it needs the internet and spends their rate limits:
 * FRESHBOOT_LIVE=1 npx vitest run src/backend/tests/follow/live.test.ts
 */
describe.runIf(process.env.FRESHBOOT_LIVE === "1")("real servers", () => {
  const where = {
    allow: [],
    own: [],
    token: null,
    githubApi: "https://api.github.com",
  };

  test.each([
    "https://github.com/muesli/duf",
    "https://gitlab.com/gitlab-org/cli",
    "https://codeberg.org/Codeberg/pages-server",
    "https://gitea.com/gitea/tea",
  ])(
    "%s has releases with files",
    async (link) => {
      const found = await findLink(new URL(link), where);
      const { repo } = found!;
      const provider = providers[repo.kind];
      const list = await provider.list(repo, where, null);
      const release = list!.releases.find(({ assets }) => assets.length > 0)!;
      expect(release.publishedAt).not.toBeNull();
      const assets = installable(await provider.assets(repo, release, where));
      expect(assets.length).toBeGreaterThan(0);
      // Asked again with what it gave, it may say nothing changed.
      const again = await provider.list(repo, where, list!.validator);
      if (again) expect(again.releases[0]?.tag).toBe(list!.releases[0]?.tag);
    },
    60_000,
  );
});
