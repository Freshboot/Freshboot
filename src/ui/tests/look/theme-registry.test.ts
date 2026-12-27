import { describe, expect, it } from "vitest";
import i18n from "i18next";
import "@/lib/i18n";
import {
  effectiveThemeId,
  groupThemes,
  resolveTheme,
  themeLabel,
} from "@/look/theme-registry";
import type { ThemeFile } from "@/theme/theme-file";

const own: ThemeFile = {
  format: 1,
  name: "Mine",
  base: "light",
  tokens: { accent: "#ff0000" },
};

describe("theme registry", () => {
  it("keeps a known id and falls back to System for a gone one", () => {
    expect(effectiveThemeId("dracula", null)).toBe("dracula");
    expect(effectiveThemeId("own", own)).toBe("own");
    expect(effectiveThemeId("own", null)).toBe("system");
    expect(effectiveThemeId("paper", null)).toBe("system");
  });

  it("draws System with what the OS says", () => {
    expect(resolveTheme("system", null).id).toBe("light");
    expect(resolveTheme("own", own).swatch.accent).toBe("#ff0000");
  });

  it("puts every theme under one heading", () => {
    const themes = [resolveTheme("dark", null), resolveTheme("own", own)];
    const groups = groupThemes(themes, i18n.t);
    expect(
      groups.map((group) => group.themes.map((theme) => theme.id)),
    ).toEqual([["dark"], ["own"]]);
    expect(themes.map((theme) => themeLabel(theme, i18n.t))).toEqual([
      "Dark",
      "Mine",
    ]);
  });
});
