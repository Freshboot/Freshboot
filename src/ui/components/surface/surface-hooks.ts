import { createContext, useCallback, useContext } from "react";
import type {
  SurfaceKind,
  ConfirmOptions,
} from "@/components/surface/surface-scope";

export interface ScopeValue {
  kind: SurfaceKind;
  overlay: HTMLElement | null;
  openView: (id: string) => void;
  closeView: (id: string) => void;
  topView: string | null;
  confirm: (options: ConfirmOptions) => Promise<boolean>;
  close: (() => void) | null;
}

export const ScopeContext = createContext<ScopeValue | null>(null);

/** Closes the surface this code renders in, or null when it can't be closed. */
export function useSurfaceClose(): (() => void) | null {
  return useContext(ScopeContext)?.close ?? null;
}

/**
 * Asks a yes or no question over the surface that called it. Enter confirms
 * and Esc cancels, before anything under it sees the key.
 */
export function useConfirm(): (options: ConfirmOptions) => Promise<boolean> {
  const scope = useContext(ScopeContext);
  return useCallback(
    (options: ConfirmOptions) => {
      if (scope) return scope.confirm(options);
      const text = [options.title, options.description]
        .filter((part) => typeof part === "string")
        .join("\n\n");
      return Promise.resolve(window.confirm(text));
    },
    [scope],
  );
}
