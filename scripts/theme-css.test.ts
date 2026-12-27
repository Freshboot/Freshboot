import fs from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";

const ui = path.join(import.meta.dirname, "../src/ui");
const css = fs.readFileSync(path.join(ui, "theme.css"), "utf8");

it("draws plain border classes at the theme line width", () => {
  expect(css).toContain("--default-border-width: var(--fb-line-width);");
});

it("defines every container size the screens use", () => {
  const used = new Set<string>();
  for (const file of fs.readdirSync(ui, { recursive: true }) as string[]) {
    if (file.startsWith("tests") || !/\.tsx?$/.test(file)) continue;
    const text = fs.readFileSync(path.join(ui, file), "utf8");
    for (const m of text.matchAll(/[\s"'`]@(\d?x[sl]|sm|md|lg)(?:\/[\w-]+)?:/g))
      used.add(m[1]);
  }
  expect(used.size).toBeGreaterThan(0);
  for (const size of used) expect(css).toContain(`--container-${size}:`);
});
