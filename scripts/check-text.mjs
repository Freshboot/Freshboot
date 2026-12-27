// Fails on em and en dashes in any file Git knows or would add.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { isMain, repoRoot, report } from "./lib/repo.mjs";

const DASH = /[\u2013\u2014]/;
const BINARY = /\.(png|jpe?g|gif|webp|ico|icns|woff2?|ttf|eot|bin|mp4)$/;

/** Lines of a text that hold a dash, as "name:line". */
export function dashLines(name, text) {
  return text
    .split("\n")
    .flatMap((line, at) => (DASH.test(line) ? [`${name}:${at + 1}`] : []));
}

function files() {
  return execFileSync(
    "git",
    ["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
    { cwd: repoRoot, encoding: "utf8" },
  )
    .split("\0")
    .filter((name) => name && !BINARY.test(name))
    .filter((name) => fs.existsSync(path.join(repoRoot, name)));
}

if (isMain(import.meta.url)) {
  report(
    "No em or en dashes. Use a comma, a period or a plain hyphen:",
    files().flatMap((name) =>
      dashLines(name, fs.readFileSync(path.join(repoRoot, name), "utf8")),
    ),
  );
}
