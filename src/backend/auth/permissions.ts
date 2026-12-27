import { roles, type Role } from "../../types/accounts.ts";

/** Who is asking. */
export type Caller =
  | { kind: "nobody" }
  | { kind: "host"; hostId: string }
  | {
      kind: "user";
      id: string;
      name: string;
      role: Role;
      /** What they showed. "dev" is development mode, where that is nothing. */
      via: { type: "session" | "key"; id: string } | { type: "dev" };
    }
  | {
      /** Somebody who opened a shared link, also with an account. */
      kind: "guest";
      id: string;
      /** The one link this counts for. */
      share: string;
      name: string;
      /** They have an account, so the name is really theirs. */
      known: boolean;
    };

/**
 * Who may use a route: everyone, a host, whoever opened the shared link in its
 * path, or a role and the ones above it.
 */
export const accesses = ["public", "host", "guest", ...roles] as const;
export type Access = (typeof accesses)[number];

/** Something with an owner, like a test or an app. */
export interface Owned {
  /** Null when the account is gone. */
  ownerId: string | null;
  /** Only for the owner and admins. */
  private: boolean;
}

/**
 * The one place that says who may do what. Routes, sockets and events all ask
 * it.
 *
 * - see: everyone signed in, but a private thing only its owner
 * - share: members, for what they may see
 * - change: members, for what is their own
 *
 * An admin may do all of it. A guest may do none of it, src/backend/share says
 * what their link gives them.
 */
export function can(caller: Caller, access: Access): boolean;
export function can(
  caller: Caller,
  action: "see" | "share" | "change",
  thing: Owned,
): boolean;
export function can(
  caller: Caller,
  what: Access | "see" | "share" | "change",
  thing?: Owned,
): boolean {
  if (what === "public") return true;
  if (what === "host") return caller.kind === "host";
  if (what === "guest") return caller.kind === "guest";
  if (caller.kind !== "user") return false;
  const atLeast = (role: Role) =>
    roles.indexOf(caller.role) >= roles.indexOf(role);
  if (what !== "see" && what !== "share" && what !== "change") {
    return atLeast(what);
  }
  if (atLeast("admin")) return true;
  if (!thing) return false;
  const own = thing.ownerId === caller.id;
  const seen = own || !thing.private;
  if (what === "see") return seen;
  return atLeast("member") && (what === "share" ? seen : own);
}

/** The lower one of two roles. */
export const lowerRole = (a: Role, b: Role): Role =>
  roles.indexOf(a) < roles.indexOf(b) ? a : b;
