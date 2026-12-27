import { createStore } from "@/data/store";
import { get, onUnauthorized, send } from "@/lib/api";
import { navigate } from "@/lib/router";
import { AuthState, roles, type Me, type Role } from "@/types/accounts";

export const session = createStore<{
  status:
    | "loading"
    | "unreachable"
    /** There is no account yet. */
    | "setup"
    | "signed_out"
    /** Signed in before, and the session is over now. */
    | "expired"
    | "signed_in";
  me: Me | null;
}>({ status: "loading", me: null });

let loading: Promise<void> | null = null;

async function load() {
  try {
    const { setup, me } = await get("/auth", AuthState);
    const before = session.get().status;
    if (me) session.set({ status: "signed_in", me });
    else if (setup) session.set({ status: "setup", me: null });
    else {
      const over = before === "signed_in" || before === "expired";
      session.set({ status: over ? "expired" : "signed_out", me: null });
    }
  } catch {
    // Somebody already in the app keeps what is on the screen.
    if (session.get().status === "loading") {
      session.set({ status: "unreachable" });
    }
  }
}

let again = false;

/** Asks the server again who is signed in. */
export function refreshSession(): Promise<void> {
  if (loading) {
    // The running question may be from before the change.
    again = true;
    return loading;
  }
  loading = (async () => {
    do {
      again = false;
      await load();
    } while (again);
    loading = null;
  })();
  return loading;
}

onUnauthorized(() => {
  if (session.get().status === "signed_in") void refreshSession();
});

export async function signOut() {
  await send("POST", "/auth/sign-out");
  session.set({ status: "signed_out", me: null });
  navigate("/", { replace: true });
}

export const atLeast = (role: Role, needed: Role) =>
  roles.indexOf(role) >= roles.indexOf(needed);

/** Whether the person signed in may do what needs this role. */
export function useCan(needed: Role): boolean {
  return session.use(({ me }) => !!me && atLeast(me.role, needed));
}

export function useMe(): Me {
  const me = session.use((state) => state.me);
  if (!me) throw new Error("nobody is signed in");
  return me;
}
