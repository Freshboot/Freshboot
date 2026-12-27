import { useSyncExternalStore } from "react";

/** One value many parts of the app read and a few change. */
export function createStore<T>(initial: T) {
  let state = initial;
  const listeners = new Set<() => void>();
  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => void listeners.delete(listener);
  };
  return {
    get: () => state,
    set(change: Partial<T> | ((state: T) => Partial<T>)) {
      const patch = typeof change === "function" ? change(state) : change;
      state = { ...state, ...patch };
      for (const listener of listeners) listener();
    },
    /** Reads one part. It has to be the same value until it changes. */
    use: <S>(select: (state: T) => S): S =>
      useSyncExternalStore(subscribe, () => select(state)),
  };
}
