// Builds the Go programs into go/bin. Without arguments it builds for this
// computer, with names only those, with --all for everything a release needs.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { isMain, repoRoot } from "./lib/repo.mjs";

const targets = [
  ["freshboot-host", "linux", "amd64"],
  ["freshboot-host", "linux", "arm64"],
  ["freshboot", "linux", "amd64"],
  ["freshboot", "linux", "arm64"],
  ["freshboot", "darwin", "amd64"],
  ["freshboot", "darwin", "arm64"],
  ["freshboot", "windows", "amd64"],
  ["freshboot", "windows", "arm64"],
  ["freshboot-helper", "linux", "amd64"],
  ["freshboot-helper", "linux", "arm64"],
  ["freshboot-helper", "windows", "amd64"],
];

function build(program, output, env = {}) {
  const { version } = JSON.parse(
    fs.readFileSync(`${repoRoot}/package.json`, "utf8"),
  );
  const name = "github.com/Freshboot/Freshboot/go/internal/version.Version";
  execFileSync(
    "go",
    [
      "build",
      "-trimpath",
      `-ldflags=-s -w -X ${name}=${version}`,
      `-o=bin/${output}`,
      `./cmd/${program}`,
    ],
    {
      cwd: `${repoRoot}/go`,
      stdio: "inherit",
      env: { ...process.env, CGO_ENABLED: "0", ...env },
    },
  );
}

/** Builds one program for this computer and gives its path. */
export function buildHere(program) {
  const output = process.platform === "win32" ? `${program}.exe` : program;
  build(program, output);
  return `${repoRoot}/go/bin/${output}`;
}

if (isMain(import.meta.url)) {
  if (process.argv.includes("--all")) {
    for (const [program, os, arch] of targets) {
      const end = os === "windows" ? ".exe" : "";
      build(program, `${program}-${os}-${arch}${end}`, {
        GOOS: os,
        GOARCH: arch,
      });
    }
  } else {
    const named = process.argv.slice(2);
    const every = new Set(targets.map(([name]) => name));
    for (const program of named.length > 0 ? named : every) {
      buildHere(program);
    }
  }
}
