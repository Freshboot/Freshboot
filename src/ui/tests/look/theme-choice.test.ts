import { beforeEach, describe, expect, it, vi } from "vitest";

const KEY = "freshboot-look-choice";

async function load() {
  vi.resetModules();
  return import("@/look/theme-choice");
}

describe("theme choice", () => {
  beforeEach(() => localStorage.clear());

  it("starts with no own theme and normal density", async () => {
    const { getLookChoice } = await load();
    expect(getLookChoice()).toEqual({ own: null, density: "normal" });
  });

  it("keeps a change in this browser", async () => {
    const first = await load();
    first.saveLookChoice({ density: "roomy" });
    const second = await load();
    expect(second.getLookChoice().density).toBe("roomy");
  });

  it("drops a saved theme or density it can't use", async () => {
    localStorage.setItem(
      KEY,
      JSON.stringify({ own: { format: 9 }, density: "huge" }),
    );
    const { getLookChoice } = await load();
    expect(getLookChoice()).toEqual({ own: null, density: "normal" });
  });
});
