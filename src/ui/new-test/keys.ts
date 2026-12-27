import { useEffect } from "react";
import { navigate } from "@/lib/router";

/** What the button says it can be opened with. */
export const NEW_TEST_KEYS = "Control+Shift+N Alt+N";

/**
 * Ctrl+Shift+N opens a new test from everywhere, also from inside a machine.
 * Most browsers keep that one for themselves unless Freshboot is installed as
 * an app, so Alt+N does it too while no machine takes the keys.
 */
export function useNewTestKeys(allowed: boolean) {
  useEffect(() => {
    if (!allowed) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.code !== "KeyN" || event.metaKey) return;
      const everywhere = event.ctrlKey && event.shiftKey && !event.altKey;
      const { target } = event;
      const taken =
        target instanceof Element && target.closest("[data-takes-keys]");
      const here = event.altKey && !event.ctrlKey && !event.shiftKey && !taken;
      if (!everywhere && !here) return;
      event.preventDefault();
      event.stopPropagation();
      navigate("/tests/new");
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [allowed]);
}
