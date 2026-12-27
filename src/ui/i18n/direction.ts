/**
 * Which way the page reads. Only the layout follows it: machine screens, code,
 * paths and addresses stay left to right (see theme/direction.css).
 */

import { useSyncExternalStore } from "react";

export type Direction = "ltr" | "rtl";

const RTL_LANGUAGES = new Set(["ar", "fa", "he", "ur"]);

/** Set by the gallery's ?dir=, so a look can be checked in any language. */
let forced: Direction | null = null;
const listeners = new Set<() => void>();

function languageDirection(language: string): Direction {
  return RTL_LANGUAGES.has(language.split("-")[0].toLowerCase())
    ? "rtl"
    : "ltr";
}

export function isRtl(): boolean {
  return (
    typeof document !== "undefined" && document.documentElement.dir === "rtl"
  );
}

/** The page's direction, also after a language change. */
export function useDirection(): Direction {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => (isRtl() ? "rtl" : "ltr"),
  );
}

/** 1 when a line runs to the right, -1 when it runs to the left. */
export function inlineSign(): 1 | -1 {
  return isRtl() ? -1 : 1;
}

/** Sets the page's language and direction. */
function applyDocumentLanguage(language: string): void {
  if (typeof document === "undefined") return;
  document.documentElement.lang = language;
  document.documentElement.dir = forced ?? languageDirection(language);
  for (const listener of listeners) listener();
}

export function forceDirection(direction: Direction | null): void {
  forced = direction;
  if (typeof document === "undefined") return;
  applyDocumentLanguage(document.documentElement.lang || "en");
}
