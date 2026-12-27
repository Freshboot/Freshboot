/**
 * The built in theme presets: dark ones, light ones, then high contrast and
 * colorblind. Each one is a plain theme file over Dark or Light, read the same
 * way as a file someone imports, and must pass the contrast check
 * (tests/theme/presets.test.ts). Ids are saved, so never rename or remove one.
 */
import { parseThemeFile, type ThemeFile } from "./theme-file";
import ayuDark from "./presets/ayu-dark.json";
import black from "./presets/black.json";
import catppuccinLatte from "./presets/catppuccin-latte.json";
import catppuccin from "./presets/catppuccin.json";
import colorblindDark from "./presets/colorblind-dark.json";
import colorblindLight from "./presets/colorblind-light.json";
import dracula from "./presets/dracula.json";
import everforest from "./presets/everforest.json";
import githubDark from "./presets/github-dark.json";
import githubLight from "./presets/github-light.json";
import gruvboxLight from "./presets/gruvbox-light.json";
import gruvbox from "./presets/gruvbox.json";
import highContrastDark from "./presets/high-contrast-dark.json";
import highContrastLight from "./presets/high-contrast-light.json";
import kanagawa from "./presets/kanagawa.json";
import midnight from "./presets/midnight.json";
import monokai from "./presets/monokai.json";
import nightOwl from "./presets/night-owl.json";
import nord from "./presets/nord.json";
import oneDark from "./presets/one-dark.json";
import oneLight from "./presets/one-light.json";
import originalDark from "./presets/original-dark.json";
import originalLight from "./presets/original-light.json";
import rosePineDawn from "./presets/rose-pine-dawn.json";
import rosePine from "./presets/rose-pine.json";
import solarizedLight from "./presets/solarized-light.json";
import solarized from "./presets/solarized.json";
import synthwave from "./presets/synthwave.json";
import tokyoNight from "./presets/tokyo-night.json";

export interface ThemePreset {
  /** The id saved as the user's theme. */
  id: string;
  theme: ThemeFile;
}

function preset(id: string, file: unknown): ThemePreset {
  const parsed = parseThemeFile(file);
  if (parsed.ok === false) throw new Error(`${id}.json: ${parsed.error}`);
  return { id, theme: parsed.theme };
}

export const THEME_PRESETS: readonly ThemePreset[] = [
  preset("midnight", midnight),
  preset("black", black),
  preset("ayu-dark", ayuDark),
  preset("catppuccin", catppuccin),
  preset("dracula", dracula),
  preset("everforest", everforest),
  preset("github-dark", githubDark),
  preset("gruvbox", gruvbox),
  preset("kanagawa", kanagawa),
  preset("monokai", monokai),
  preset("night-owl", nightOwl),
  preset("nord", nord),
  preset("one-dark", oneDark),
  preset("rose-pine", rosePine),
  preset("solarized", solarized),
  preset("synthwave", synthwave),
  preset("tokyo-night", tokyoNight),
  preset("original-dark", originalDark),
  preset("catppuccin-latte", catppuccinLatte),
  preset("github-light", githubLight),
  preset("gruvbox-light", gruvboxLight),
  preset("one-light", oneLight),
  preset("rose-pine-dawn", rosePineDawn),
  preset("solarized-light", solarizedLight),
  preset("original-light", originalLight),
  preset("high-contrast-dark", highContrastDark),
  preset("high-contrast-light", highContrastLight),
  preset("colorblind-dark", colorblindDark),
  preset("colorblind-light", colorblindLight),
];
