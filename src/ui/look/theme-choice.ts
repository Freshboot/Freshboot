/** The person's own theme and density, kept in this browser. */
import { useSyncExternalStore } from "react";
import { createListeners } from "@/lib/listeners";
import { readLocalJson, saveLocalJson } from "@/lib/local-storage";
import { isDensity, parseThemeFile, type ThemeFile } from "@/theme/theme-file";
import type { Density } from "@/theme/tokens";

export interface LookChoice {
  own: ThemeFile | null;
  density: Density;
}

const LOOK_KEY = "freshboot-look-choice";
const listeners = createListeners();
let current: LookChoice | undefined;

function read(): LookChoice {
  const saved = readLocalJson(LOOK_KEY) as Partial<LookChoice> | null;
  const own = saved?.own ? parseThemeFile(saved.own) : null;
  return {
    own: own?.ok ? own.theme : null,
    density: isDensity(saved?.density) ? saved.density : "normal",
  };
}

export function getLookChoice(): LookChoice {
  return (current ??= read());
}

/** @public The settings page saves here. */
export function saveLookChoice(patch: Partial<LookChoice>): void {
  current = { ...getLookChoice(), ...patch };
  saveLocalJson(LOOK_KEY, current);
  listeners.emit();
}

export function useLookChoice(): LookChoice {
  return useSyncExternalStore(
    listeners.subscribe,
    getLookChoice,
    getLookChoice,
  );
}
