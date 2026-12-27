import { describe, expect, it } from "vitest";
import { docsUrl } from "@/lib/docs";
import pages from "@/lib/docs-pages.json";

describe("docsUrl", () => {
  it("builds full links to the docs pages", () => {
    expect(docsUrl()).toBe(`https://docs.freshboot.site/`);
    expect(docsUrl("install")).toBe(
      `https://docs.freshboot.site/start/install/`,
    );
  });

  it("keeps every page a relative path with a trailing slash", () => {
    for (const path of Object.values(pages)) {
      expect(path).toMatch(/^$|^[a-z][a-z0-9-]*(\/[a-z0-9-]+)*\/(#.+)?$/);
    }
  });
});
