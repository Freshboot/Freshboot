import { useEffect, useLayoutEffect, useMemo, useState } from "react";
import { useLookChoice } from "@/look/theme-choice";
import { effectiveThemeId, resolveTheme } from "@/look/theme-registry";
import {
  applyLook,
  cacheLook,
  readCachedLook,
  type AppliedLook,
} from "@/theme/apply";
import { accentTokens, useAccent } from "@/theme/accent";
import { uiFontTokens, useUiFont } from "@/theme/ui-font";
import type { ThemeBase } from "@/theme/theme-file";
import { readLocal, saveLocal } from "@/lib/local-storage";
import {
  ThemeProviderContext,
  type ThemeProviderState,
  type LookPreview,
} from "@/components/use-theme";

const THEME_KEY = "freshboot-theme";

function useSystemMode(): ThemeBase {
  const query = () =>
    window.matchMedia?.("(prefers-color-scheme: dark)").matches
      ? "dark"
      : "light";
  const [mode, setMode] = useState<ThemeBase>(query);
  useEffect(() => {
    const list = window.matchMedia?.("(prefers-color-scheme: dark)");
    if (!list) return;
    const update = () => setMode(query());
    list.addEventListener("change", update);
    return () => list.removeEventListener("change", update);
  }, []);
  return mode;
}

export function ThemeProvider({ children }: { children: React.ReactNode }) {
  const [theme, setTheme] = useState(() => {
    // The last look this browser drew.
    const cached = readCachedLook();
    if (cached) applyLook(cached);
    return readLocal(THEME_KEY) || "system";
  });
  const [themePreview, setThemePreview] = useState<string | null>(null);
  const [lookPreview, setLookPreview] = useState<LookPreview | null>(null);
  const choice = useLookChoice();
  const systemMode = useSystemMode();
  const accent = useAccent();
  const uiFont = useUiFont();

  const shownTheme = effectiveThemeId(theme, choice.own);
  const applied = useMemo<AppliedLook>(() => {
    const def = resolveTheme(themePreview ?? shownTheme, choice.own);
    const density = lookPreview?.density ?? choice.density;
    if (lookPreview?.theme) {
      return {
        base: lookPreview.theme.base,
        density,
        tokens: lookPreview.theme.tokens,
      };
    }
    // A theme being edited shows its own accent and font; otherwise a picked one wins.
    return {
      base: def.mode,
      density,
      tokens: {
        ...def.tokens,
        ...accentTokens(accent),
        ...uiFontTokens(uiFont),
      },
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the System theme follows the OS when it switches
  }, [
    themePreview,
    shownTheme,
    choice,
    lookPreview,
    systemMode,
    accent,
    uiFont,
  ]);

  useLayoutEffect(() => {
    applyLook(applied);
    if (!themePreview && !lookPreview) cacheLook(applied);
  }, [applied, themePreview, lookPreview]);

  const value: ThemeProviderState = {
    theme: shownTheme,
    mode: applied.base,
    density: applied.density,
    accent,
    setTheme: (next, persist = true) => {
      if (persist) saveLocal(THEME_KEY, next);
      setTheme(next);
    },
    setThemePreview,
    setLookPreview,
  };

  return (
    <ThemeProviderContext.Provider value={value}>
      {children}
    </ThemeProviderContext.Provider>
  );
}
