import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { ScreenSession, type ScreenOptions } from "./session";

/** One connection for as long as the part is on the page. */
export function useSession(options: ScreenOptions) {
  const [session] = useState(() => new ScreenSession(options));
  useEffect(() => session.open(), [session]);
  const state = useSyncExternalStore(session.subscribe, session.getState);
  return { session, state };
}

/**
 * Shows the picture of a session in the part that gets the ref, as large as
 * fits, only to look at. Out of sight it gets no pictures.
 */
export function useWatchedScreen<T extends HTMLElement>(
  session: ScreenSession,
) {
  const boxRef = useRef<T>(null);
  useEffect(() => {
    const box = boxRef.current;
    const { canvas } = session.painter;
    if (!box) return;
    canvas.style.cssText = "";
    canvas.style.width = canvas.style.height = "100%";
    canvas.style.objectFit = "contain";
    box.append(canvas);
    const seen = new IntersectionObserver(([entry]) => {
      session.setVisible(entry?.isIntersecting ?? true);
    });
    seen.observe(box);
    return () => {
      seen.disconnect();
      canvas.remove();
    };
  }, [session]);
  return boxRef;
}
