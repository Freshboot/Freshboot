import { cleanup } from "@testing-library/react";
import { afterEach, vi } from "vitest";

// What jsdom lacks that parts of the UI use.
globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
};

window.matchMedia ??= (query: string) =>
  ({
    matches: false,
    media: query,
    onchange: null,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
    dispatchEvent: () => false,
  }) as MediaQueryList;

if (!globalThis.localStorage) {
  for (const name of ["localStorage", "sessionStorage"]) {
    const store = new Map<string, string>();
    Object.defineProperty(globalThis, name, {
      configurable: true,
      value: {
        get length() {
          return store.size;
        },
        key: (at: number) => [...store.keys()][at] ?? null,
        getItem: (key: string) => store.get(key) ?? null,
        setItem: (key: string, value: string) => store.set(key, String(value)),
        removeItem: (key: string) => store.delete(key),
        clear: () => store.clear(),
      },
    });
  }
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});
