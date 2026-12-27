/** The sidebar's width and whether it is hidden, kept in the browser. */

const WIDTH = "freshboot-sidebar-width";
const HIDDEN = "freshboot-sidebar-hidden";
// The same limits as the sidebar token.
const MIN = 180;
const MAX = 420;

export const clampWidth = (width: number) =>
  Math.min(MAX, Math.max(MIN, Math.round(width)));

/** Null means the theme's width. */
export function readWidth(): number | null {
  const stored = Number(localStorage.getItem(WIDTH));
  return stored ? clampWidth(stored) : null;
}

export function saveWidth(width: number | null) {
  if (width === null) localStorage.removeItem(WIDTH);
  else localStorage.setItem(WIDTH, String(width));
}

export const readHidden = () => localStorage.getItem(HIDDEN) === "1";

export function saveHidden(hidden: boolean) {
  if (hidden) localStorage.setItem(HIDDEN, "1");
  else localStorage.removeItem(HIDDEN);
}
