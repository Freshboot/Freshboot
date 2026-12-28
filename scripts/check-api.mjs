// Checks openapi.json: a linter reads it, and nothing that the released API in
// openapi.released.json had may break. Needs Go. With --release it takes the
// current API as the released one.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { repoRoot } from "./lib/repo.mjs";

const released = "openapi.released.json";
const oasdiff = "github.com/oasdiff/oasdiff@v1.46.0";

function run(command, args) {
  execFileSync(command, args, {
    cwd: repoRoot,
    stdio: "inherit",
    env: {
      ...process.env,
      REDOCLY_TELEMETRY: "off",
      REDOCLY_SUPPRESS_UPDATE_NOTICE: "true",
    },
  });
}

if (process.argv.includes("--release")) {
  fs.copyFileSync(`${repoRoot}/openapi.json`, `${repoRoot}/${released}`);
} else {
  const redocly = fileURLToPath(import.meta.resolve("@redocly/cli/bin/cli.js"));
  run(process.execPath, [redocly, "lint", "openapi.json"]);
  run("go", [
    "run",
    oasdiff,
    "breaking",
    released,
    "openapi.json",
    "--fail-on",
    "ERR",
  ]);
}
