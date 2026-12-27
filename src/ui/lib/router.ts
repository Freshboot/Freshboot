import { useSyncExternalStore } from "react";

const listeners = new Set<() => void>();

function subscribe(listener: () => void) {
  listeners.add(listener);
  window.addEventListener("popstate", listener);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("popstate", listener);
  };
}

/** The address of the page that is shown. */
export function usePath(): string {
  return useSyncExternalStore(subscribe, () => window.location.pathname);
}

/** One value after the "?" of the address, like build in /tests/new?build=b_1. */
export function useQuery(name: string): string | null {
  return useSyncExternalStore(subscribe, () =>
    new URLSearchParams(window.location.search).get(name),
  );
}

/** What comes after the "#" of the address. */
export function useHash(): string {
  return useSyncExternalStore(subscribe, () => window.location.hash.slice(1));
}

/** Goes to a page. `replace` leaves no way back to the one before. */
export function navigate(to: string, { replace = false } = {}) {
  if (to === window.location.pathname + window.location.search) return;
  window.history[replace ? "replaceState" : "pushState"]({}, "", to);
  for (const listener of listeners) listener();
}

export type Route =
  | { page: "tests" | "new-test" | "apps" | "results" | "systems" | "missing" }
  | { page: "add-host" }
  | { page: "system"; system: string }
  | { page: "app"; app: string }
  | { page: "test"; test: string }
  | { page: "compare"; a: string; b: string }
  | { page: "machine"; test: string; machine: string }
  | { page: "settings"; section: string | null; item: string | null };

const ID = /^[A-Za-z0-9_-]{1,64}$/;
/** A system id can have dots, like ubuntu-26.04. */
const SYSTEM = /^[a-z0-9][a-z0-9.-]{0,63}$/;

/** What an address shows. */
export function routeOf(path: string): Route {
  const parts = path.split("/").filter(Boolean);
  const [first = "tests", second, third] = parts;
  if (path === "/systems/add-host") return { page: "add-host" };
  if (first === "systems" && second && !third && SYSTEM.test(second)) {
    return { page: "system", system: second };
  }
  if (parts.length > 3 || (second && !ID.test(second))) {
    return { page: "missing" };
  }
  if (first === "tests") {
    if (!second) return { page: "tests" };
    if (second === "new" && !third) return { page: "new-test" };
    if (!third) return { page: "test", test: second };
    if (ID.test(third)) {
      return { page: "machine", test: second, machine: third };
    }
    return { page: "missing" };
  }
  if (first === "results" && second && third && ID.test(third)) {
    return { page: "compare", a: second, b: third };
  }
  if (first === "settings" && (!third || ID.test(third))) {
    return { page: "settings", section: second ?? null, item: third ?? null };
  }
  if (third) return { page: "missing" };
  if (first === "apps" && second) return { page: "app", app: second };
  if (!second && (first === "apps" || first === "results")) {
    return { page: first };
  }
  if (!second && first === "systems") return { page: first };
  return { page: "missing" };
}
