// The text of a release, cut from CHANGELOG.md: scripts/release/notes.mjs 0.1.0
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { isMain, repoRoot } from "../lib/repo.mjs";

const image = "ghcr.io/freshboot/freshboot";

/** The lines under "## <version>", without the heading. */
export function changesOf(changelog, version) {
  const [, rest] = `\n${changelog}`.split(`\n## ${version}\n`);
  const changes = rest?.split("\n## ")[0].trim();
  if (!changes) throw new Error(`CHANGELOG.md has nothing for ${version}`);
  return changes;
}

export function releaseNotes(changelog, version) {
  return `${changesOf(changelog, version)}

## Install

On a Linux server with Docker. Machines need \`/dev/kvm\`.

\`\`\`bash
docker run -d --name freshboot --restart unless-stopped --device /dev/kvm -p 8400:8400 -v freshboot-data:/data ${image}:${version}
\`\`\`

Then open \`http://your-server:8400\` and make the first account. Or use \`compose.yaml\` from the files below.

## Check what you downloaded

With the [GitHub CLI](https://cli.github.com):

\`\`\`bash
gh attestation verify oci://${image}:${version} --repo Freshboot/Freshboot
gh attestation verify freshboot-linux-amd64 --repo Freshboot/Freshboot
sha256sum -c SHA256SUMS --ignore-missing
\`\`\`

The \`freshboot-*\` programs are the command line tool. The archives ending in \`-source\` are the source of the GPL and LGPL programs in the image, see [THIRD_PARTY.md](https://github.com/Freshboot/Freshboot/blob/v${version}/THIRD_PARTY.md).
`;
}

if (isMain(import.meta.url)) {
  const changelog = fs.readFileSync(
    path.join(repoRoot, "CHANGELOG.md"),
    "utf8",
  );
  process.stdout.write(releaseNotes(changelog, process.argv[2] ?? ""));
}
