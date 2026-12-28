import { createStore } from "@/data/store";

export type DetailsTab =
  | "activity"
  | "files"
  | "logs"
  | "app"
  | "changes"
  | "network"
  | "notes"
  | "about";

/** The side list of the machine view. It stays as it is between machines. */
export const details = createStore<{ open: boolean; tab: DetailsTab }>({
  open: false,
  tab: "activity",
});

export const showDetails = (tab: DetailsTab) =>
  details.set({ open: true, tab });
