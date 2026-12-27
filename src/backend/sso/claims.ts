/** Reads what a provider says about a person. All of it is text from outside. */
import { roles, Username, type Role } from "../../types/accounts.ts";
import type { SsoProviderInput } from "../../types/sso.ts";

type Claims = Record<string, unknown>;

const textOf = (value: unknown): string | null => {
  if (typeof value !== "string") return null;
  return value.trim().slice(0, 254) || null;
};

/** Later ones only fill what the first ones don't say. */
function first(all: Claims[], name: string): string | null {
  for (const claims of all) {
    const text = textOf(claims[name]);
    if (text) return text;
  }
  return null;
}

/** The email, and whether the provider checked it. Both from one place. */
export function emailOf(
  all: Claims[],
): { email: string; checked: boolean } | null {
  for (const claims of all) {
    const email = textOf(claims.email)?.toLowerCase();
    if (!email || !/^[^\s@]+@[^\s@]+$/.test(email)) continue;
    const { email_verified: checked } = claims;
    return { email, checked: checked === true || checked === "true" };
  }
  return null;
}

/** What to show for an account at a provider. */
export const nameOf = (all: Claims[], subject: string): string =>
  first(all, "preferred_username") ??
  first(all, "email") ??
  first(all, "name") ??
  subject.slice(0, 254);

/** A username for a new account. Characters we don't take become dashes. */
export function usernameOf(all: Claims[]): string {
  const wanted =
    first(all, "preferred_username") ??
    first(all, "nickname") ??
    first(all, "email") ??
    first(all, "name") ??
    "";
  const text = (wanted.split("@")[0] ?? "")
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^[._-]+|[._-]+$/g, "")
    .slice(0, 28);
  return Username.safeParse(text).success ? text : "user";
}

/** Providers write the same group as "/Admins", "admins" or a key. */
const plain = (group: string) => group.trim().replace(/^\/+/, "").toLowerCase();

function valueAt(claims: Claims, claim: string): unknown {
  if (claims[claim] !== undefined) return claims[claim];
  // Like realm_access.roles
  let at: unknown = claims;
  for (const part of claim.split(".")) {
    at =
      typeof at === "object" && at !== null ? (at as Claims)[part] : undefined;
  }
  return at;
}

export function groupsOf(all: Claims[], claim: string): Set<string> {
  const groups = new Set<string>();
  for (const claims of all) {
    const value = valueAt(claims, claim);
    const list = Array.isArray(value)
      ? value
      : typeof value === "string"
        ? value.split(",")
        : typeof value === "object" && value !== null
          ? Object.keys(value)
          : [];
    for (const one of list) if (typeof one === "string") groups.add(plain(one));
  }
  return groups;
}

/** The role the groups give, or null when the provider does not decide it. */
export function roleOf(
  {
    roleGroups,
    groupsClaim,
    defaultRole,
  }: Pick<SsoProviderInput, "roleGroups" | "groupsClaim" | "defaultRole">,
  all: Claims[],
): Role | null {
  if (roles.every((role) => roleGroups[role].length === 0)) return null;
  const groups = groupsOf(all, groupsClaim);
  const best = roles.findLast((role) =>
    roleGroups[role].some((group) => groups.has(plain(group))),
  );
  return best ?? defaultRole;
}
