// Tests mirror the source in their own folders and never sit next to it.
import fs from "node:fs";
import { isMain, repoRoot, report } from "./lib/repo.mjs";

const TEST = /\.(test|spec)\.tsx?$/;
const ALLOWED = [
  /^src\/backend\/tests\/.*\.test\.ts$/,
  /^src\/ui\/tests\/.*\.test\.tsx?$/,
  /^scripts\/.*\.test\.ts$/,
  /^e2e\/.*\.spec\.ts$/,
];

/** The test files among these paths that are in the wrong place. */
export function misplaced(files) {
  return files
    .filter((file) => TEST.test(file))
    .filter((file) => !ALLOWED.some((pattern) => pattern.test(file)))
    .sort();
}

if (isMain(import.meta.url)) {
  const files = ["src", "scripts", "e2e"].flatMap((dir) =>
    fs
      .readdirSync(`${repoRoot}/${dir}`, { recursive: true })
      .map((file) => `${dir}/${String(file).replaceAll("\\", "/")}`),
  );
  report(
    "Tests belong in src/backend/tests/, src/ui/tests/, scripts/ or e2e/:",
    misplaced(files),
  );
}
