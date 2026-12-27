import { useEffect, useState, useSyncExternalStore } from "react";
import { ScreenSession, type ScreenOptions } from "./session";

/** One connection for as long as the part is on the page. */
export function useSession(options: ScreenOptions) {
  const [session] = useState(() => new ScreenSession(options));
  useEffect(() => session.open(), [session]);
  const state = useSyncExternalStore(session.subscribe, session.getState);
  return { session, state };
}
