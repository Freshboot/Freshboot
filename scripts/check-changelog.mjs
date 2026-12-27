// Checks the shape of CHANGELOG.md. Release notes are cut out of it.
import fs from "node:fs";
import path from "node:path";
import { isMain, repoRoot, report } from "./lib/repo.mjs";

const SECTIONS = ["Added", "Changed", "Fixed", "Removed"];

function newer(a, b) {
  const left = a.split(".").map(Number);
  const right = b.split(".").map(Number);
  for (let at = 0; at < 3; at++) {
    if (left[at] !== right[at]) return left[at] > right[at];
  }
  return false;
}

/** Everything wrong with a changelog whose newest version should be `version`. */
export function changelogProblems(text, version) {
  const problems = [];
  const versions = [];
  let section = -1;
  let bullets = 0;
  const closeSection = (at) => {
    if (section >= 0 && bullets === 0) {
      problems.push(`line ${at}: the section before this has no bullets`);
    }
  };
  const lines = text.split("\n");
  lines.forEach((line, index) => {
    const at = index + 1;
    if (line.trim() === "" || line === "# Changelog") return;
    if (line.startsWith("## ")) {
      closeSection(at);
      const name = line.slice(3);
      if (!/^\d+\.\d+\.\d+$/.test(name)) {
        problems.push(`line ${at}: "${name}" is not a version like 1.2.3`);
      } else if (versions.length > 0 && !newer(versions.at(-1), name)) {
        problems.push(`line ${at}: ${name} must be older than the one above`);
      }
      versions.push(name);
      section = -1;
      bullets = 0;
    } else if (line.startsWith("### ")) {
      closeSection(at);
      const next = SECTIONS.indexOf(line.slice(4));
      if (next === -1) {
        problems.push(`line ${at}: use one of ${SECTIONS.join(", ")}`);
      } else if (next <= section) {
        problems.push(`line ${at}: sections go ${SECTIONS.join(", ")}`);
      }
      section = next === -1 ? section : next;
      bullets = 0;
    } else if (line.startsWith("- ")) {
      if (section === -1) problems.push(`line ${at}: bullet outside a section`);
      if (/\.$/.test(line)) problems.push(`line ${at}: no period at the end`);
      bullets++;
    } else if (!line.startsWith("  ")) {
      problems.push(`line ${at}: only headings and bullets starting with "- "`);
    }
  });
  closeSection(lines.length);
  if (versions[0] !== version) {
    problems.push(`the top version is ${versions[0]}, package.json ${version}`);
  }
  return problems;
}

if (isMain(import.meta.url)) {
  const read = (name) => fs.readFileSync(path.join(repoRoot, name), "utf8");
  report(
    "CHANGELOG.md:",
    changelogProblems(
      read("CHANGELOG.md"),
      JSON.parse(read("package.json")).version,
    ),
  );
}
