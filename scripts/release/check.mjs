// What has to agree before a release: scripts/release/check.mjs 0.1.0
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { changelogProblems } from "../check-changelog.mjs";
import { isMain, repoRoot, report } from "../lib/repo.mjs";

const read = (root, name) => fs.readFileSync(path.join(root, name), "utf8");
const argOf = (text, name) =>
  new RegExp(`^ARG ${name}=(.+)$`, "m").exec(text)?.[1];

/** Where a version number is written down, and what it has to say there. */
export function versionProblems(version, root = repoRoot) {
  if (!/^\d+\.\d+\.\d+$/.test(version)) {
    return [`"${version}" is not a version like 1.2.3`];
  }
  const json = (name) => JSON.parse(read(root, name));
  const lock = json("package-lock.json");
  const found = {
    "package.json": json("package.json").version,
    "package-lock.json": lock.version,
    "package-lock.json packages": lock.packages[""].version,
    "openapi.json": json("openapi.json").info.version,
  };
  return [
    ...Object.entries(found)
      .filter(([, has]) => has !== version)
      .map(([name, has]) => `${name} says ${has}, not ${version}`),
    ...changelogProblems(read(root, "CHANGELOG.md"), version).map(
      (problem) => `CHANGELOG.md: ${problem}`,
    ),
  ];
}

/** THIRD_PARTY.md has to name the versions that are really built. */
export function thirdPartyProblems(root = repoRoot) {
  const text = read(root, "THIRD_PARTY.md");
  const dockerfile = read(root, "docker/Dockerfile");
  const built = {
    QEMU: argOf(read(root, "docker/qemu/Dockerfile"), "QEMU_VERSION"),
    ffmpeg: argOf(read(root, "docker/ffmpeg/Dockerfile"), "FFMPEG_VERSION"),
    "Node.js": /^FROM node:([\d.]+)-/m.exec(dockerfile)?.[1],
  };
  return Object.entries(built)
    .filter(([name, version]) => {
      const section = text.split(`\n## ${name}\n`)[1]?.split("\n## ")[0];
      return !section?.includes(`Version ${version}`);
    })
    .map(([name, version]) => `THIRD_PARTY.md: ${name} has to say ${version}`);
}

/** The API of a release is the one later changes are compared with. */
export function apiProblems(root = repoRoot) {
  return read(root, "openapi.json") === read(root, "openapi.released.json")
    ? []
    : ["openapi.released.json is old: run npm run openapi:release and commit"];
}

if (isMain(import.meta.url)) {
  const version = process.argv[2] ?? "";
  report(`Not ready to release ${version}:`, [
    ...versionProblems(version),
    ...thirdPartyProblems(),
    ...apiProblems(),
  ]);
  console.log(`Ready to release ${version}`);
}
