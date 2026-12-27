import type { TFunction } from "i18next";
import { useMemo } from "react";
import { TOKENS_BY_NAME } from "@/theme/tokens";
import type { ThemeBase, ThemeFile } from "@/theme/theme-file";
import { THEME_PRESETS } from "@/theme/presets";
import { getLookChoice, useLookChoice } from "./theme-choice";

/** Follows the OS between Dark and Light. Not a real theme. */
const SYSTEM_THEME = "system";
/** The person's own theme, made in the theme editor or imported. */
const OWN_THEME = "own";

interface ThemeSwatch {
  background: string;
  panel: string;
  text: string;
  accent: string;
}

export interface ThemeDef {
  id: string;
  /** The theme file's name. Dark and Light are named by themeLabel. */
  name: string;
  builtin: boolean;
  mode: ThemeBase;
  /** Only the tokens this theme changes from its base. */
  tokens: ThemeFile["tokens"];
  swatch: ThemeSwatch;
}

function tokenValue(
  base: ThemeBase,
  tokens: ThemeFile["tokens"],
  name: string,
): string {
  const own = tokens[name];
  if (typeof own === "string") return own;
  return String(TOKENS_BY_NAME.get(name)?.[base] ?? "");
}

function swatchFor(base: ThemeBase, tokens: ThemeFile["tokens"]): ThemeSwatch {
  return {
    background: tokenValue(base, tokens, "content"),
    panel: tokenValue(base, tokens, "frame"),
    text: tokenValue(base, tokens, "fg"),
    accent: tokenValue(base, tokens, "accent"),
  };
}

function fromFile(id: string, theme: ThemeFile, builtin: boolean): ThemeDef {
  return {
    id,
    name: theme.name,
    builtin,
    mode: theme.base,
    tokens: theme.tokens,
    swatch: swatchFor(theme.base, theme.tokens),
  };
}

function plain(id: ThemeBase): ThemeDef {
  return fromFile(id, { format: 1, name: id, base: id, tokens: {} }, true);
}

/** Dark and Light (the token defaults), then the presets. */
const BUILTIN_THEMES: readonly ThemeDef[] = [
  plain("dark"),
  plain("light"),
  ...THEME_PRESETS.map(({ id, theme }) => fromFile(id, theme, true)),
];

/** The built in themes, then the person's own. */
function listThemes(own: ThemeFile | null): ThemeDef[] {
  return own
    ? [...BUILTIN_THEMES, fromFile(OWN_THEME, own, false)]
    : [...BUILTIN_THEMES];
}

/** @public Theme lists on the settings page. */
export function useThemes(): ThemeDef[] {
  const { own } = useLookChoice();
  return useMemo(() => listThemes(own), [own]);
}

function getTheme(id: string, own: ThemeFile | null): ThemeDef | undefined {
  return listThemes(own).find((theme) => theme.id === id);
}

function systemMode(): ThemeBase {
  return typeof window !== "undefined" &&
    window.matchMedia?.("(prefers-color-scheme: dark)").matches
    ? "dark"
    : "light";
}

/** The theme to show for a saved id, or System when it is gone. */
export function effectiveThemeId(
  id: string,
  own: ThemeFile | null = getLookChoice().own,
): string {
  if (id === SYSTEM_THEME) return id;
  return getTheme(id, own) ? id : SYSTEM_THEME;
}

/** The theme drawn for an id, with System settled by the OS. */
export function resolveTheme(
  id: string,
  own: ThemeFile | null = getLookChoice().own,
): ThemeDef {
  const shown = effectiveThemeId(id, own);
  const theme = shown === SYSTEM_THEME ? undefined : getTheme(shown, own);
  return theme ?? plain(systemMode());
}

const ACCESS_THEMES = /^(high-contrast|colorblind)-/;

/** The headings of the theme lists, in order. */
const THEME_GROUPS = ["dark", "light", "access", "yours"] as const;

function groupOf(theme: ThemeDef): (typeof THEME_GROUPS)[number] {
  if (!theme.builtin) return "yours";
  if (ACCESS_THEMES.test(theme.id)) return "access";
  return theme.mode;
}

/** The themes under their headings, for every list to pick one from. */
export function groupThemes(
  themes: readonly ThemeDef[],
  t: TFunction,
): { label: string; themes: ThemeDef[] }[] {
  return THEME_GROUPS.map((group) => ({
    label: t(`looks.group.${group}`),
    themes: themes.filter((theme) => groupOf(theme) === group),
  })).filter((group) => group.themes.length > 0);
}

export function themeLabel(theme: ThemeDef, t: TFunction): string {
  return theme.id === "dark" || theme.id === "light"
    ? t(`looks.theme.${theme.id}`)
    : theme.name;
}
