import { describe, expect, it } from "vitest";
import { changelogProblems } from "./check-changelog.mjs";
import { misplaced } from "./check-test-locations.mjs";
import { dashLines } from "./check-text.mjs";

describe("check-text", () => {
  it("finds em and en dashes and leaves hyphens alone", () => {
    const text = "fine - here\nem \u2014 dash\n1\u20132";
    expect(dashLines("a.md", text)).toEqual(["a.md:2", "a.md:3"]);
  });
});

describe("check-test-locations", () => {
  it("only allows the test folders", () => {
    expect(
      misplaced([
        "src/backend/tests/http/app.test.ts",
        "src/ui/tests/App.test.tsx",
        "e2e/hosts.spec.ts",
        "src/backend/http/app.test.ts",
        "src/ui/App.tsx",
      ]),
    ).toEqual(["src/backend/http/app.test.ts"]);
  });
});

describe("check-changelog", () => {
  const good = "# Changelog\n\n## 0.2.0\n\n### Added\n\n- A thing\n";

  it("accepts the right shape", () => {
    expect(changelogProblems(good, "0.2.0")).toEqual([]);
    expect(
      changelogProblems(`${good}\n## 0.1.0\n\n### Fixed\n\n- B\n`, "0.2.0"),
    ).toEqual([]);
  });

  it.each([
    ["a wrong top version", good, "0.3.0"],
    ["a v in the heading", good.replace("## 0", "## v0"), "0.2.0"],
    ["a period", good.replace("thing", "thing."), "0.2.0"],
    ["an unknown section", good.replace("Added", "New"), "0.2.0"],
    ["an empty section", good.replace("- A thing", ""), "0.2.0"],
    ["versions out of order", `${good}\n## 0.3.0\n`, "0.2.0"],
    ["loose text", `${good}\nhello\n`, "0.2.0"],
  ])("refuses %s", (_name, text, version) => {
    expect(changelogProblems(text, version)).not.toEqual([]);
  });
});
