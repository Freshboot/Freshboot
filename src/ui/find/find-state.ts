import { createStore } from "@/data/store";

export const find = createStore({ open: false });

export const openFind = () => find.set({ open: true });
export const closeFind = () => find.set({ open: false });

/** Shown beside the search field. */
export const findKeys = () =>
  /Mac|iPhone|iPad/.test(navigator.userAgent) ? "⌘K" : "Ctrl K";
