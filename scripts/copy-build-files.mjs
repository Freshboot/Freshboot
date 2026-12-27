// The server reads these next to its own folder, see src/backend/config.ts.
import fs from "node:fs";
import { repoRoot } from "./lib/repo.mjs";

for (const name of ["package.json", "authz.json"]) {
  fs.copyFileSync(`${repoRoot}/${name}`, `${repoRoot}/dist/${name}`);
}
fs.cpSync(
  `${repoRoot}/src/backend/db/migrations`,
  `${repoRoot}/dist/server/backend/db/migrations`,
  { recursive: true },
);
