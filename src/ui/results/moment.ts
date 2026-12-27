import { createStore } from "@/data/store";

/** A time somebody picked in the timeline of a machine, for video and log. */
export const picked = createStore<{
  machine: string | null;
  at: string | null;
  turn: number;
}>({ machine: null, at: null, turn: 0 });

export const pick = (machine: string, at: string) =>
  picked.set(({ turn }) => ({ machine, at, turn: turn + 1 }));
