import { expect, it } from "vitest";
import type { Role } from "../../../types/accounts.ts";
import { can, type Caller } from "../../auth/permissions.ts";

const user = (id: string, role: Role): Caller => ({
  kind: "user",
  id,
  name: id,
  role,
  via: { type: "session", id: "s" },
});
const callers: Caller[] = [
  { kind: "nobody" },
  { kind: "host", hostId: "h" },
  user("viewer", "viewer"),
  user("member", "member"),
  user("owner", "member"),
  // The owner through an API key that may only look.
  { ...user("owner", "viewer"), name: "key" } as Caller,
  user("admin", "admin"),
];
const who = (action: "see" | "share" | "change", isPrivate: boolean) =>
  callers
    .filter((caller) =>
      can(caller, action, { ownerId: "owner", private: isPrivate }),
    )
    .map((caller) => (caller.kind === "user" ? caller.name : caller.kind));

it("shows things to everyone signed in, and private ones to the owner", () => {
  expect(who("see", false)).toEqual([
    "viewer",
    "member",
    "owner",
    "key",
    "admin",
  ]);
  expect(who("see", true)).toEqual(["owner", "key", "admin"]);
});

it("lets members share what they see and change what is theirs", () => {
  expect(who("share", false)).toEqual(["member", "owner", "admin"]);
  expect(who("share", true)).toEqual(["owner", "admin"]);
  expect(who("change", false)).toEqual(["owner", "admin"]);
  expect(who("change", true)).toEqual(["owner", "admin"]);
});

it("keeps things without an owner for admins", () => {
  const thing = { ownerId: null, private: true };
  expect(callers.filter((caller) => can(caller, "see", thing))).toHaveLength(1);
});
