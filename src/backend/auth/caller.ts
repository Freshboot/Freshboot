import type { Caller } from "./permissions.ts";

export type UserCaller = Extract<Caller, { kind: "user" }>;
export type GuestCaller = Extract<Caller, { kind: "guest" }>;

/** For routes that authz.json only gives to people with an account. */
export function userOf(caller: Caller): UserCaller {
  if (caller.kind !== "user") throw new Error("the caller has no account");
  return caller;
}

/** For routes that authz.json only gives to guests. */
export function guestOf(caller: Caller): GuestCaller {
  if (caller.kind !== "guest") throw new Error("the caller is no guest");
  return caller;
}

export function sessionIdOf(caller: Caller): string | null {
  return caller.kind === "user" && caller.via.type === "session"
    ? caller.via.id
    : null;
}
