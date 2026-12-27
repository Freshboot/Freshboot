import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

export const repoRoot = path.resolve(import.meta.dirname, "../..");

/** True when the file with this import.meta.url was started by node itself. */
export function isMain(url) {
  return process.argv[1] === fileURLToPath(url);
}

/** Prints the problems and ends with exit code 1, or does nothing. */
export function report(title, problems) {
  if (problems.length === 0) return;
  console.error(title);
  for (const problem of problems) console.error(`  ${problem}`);
  process.exit(1);
}
