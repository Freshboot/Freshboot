import { z } from "zod";
import { accesses, can, type Caller } from "../auth/permissions.ts";
import { readRootFile } from "../config.ts";
import { Problem } from "./errors.ts";

const Rule = z.strictObject({
  /**
   * "public" is everyone, "host" a connected host, "guest" whoever opened the
   * shared link in the path, and a role is everyone with at least that role.
   */
  access: z.enum(accesses),
  /**
   * Only for people who signed in themselves. With an API key it would let
   * whoever stole the key keep the access after the key is deleted.
   */
  session: z.literal(true).optional(),
  /** What the handler checks on top, like only seeing your own things. */
  note: z.string().optional(),
});
export type Rule = z.infer<typeof Rule>;

/** The rule for every route, by "METHOD /path". Sockets have the method WS. */
export type Rules = Record<string, Rule>;

export function readRules(): Rules {
  return z
    .strictObject({
      routes: z.record(
        z.string().regex(/^(GET|POST|PUT|PATCH|DELETE|WS) \//),
        Rule,
      ),
    })
    .parse(JSON.parse(readRootFile("authz.json"))).routes;
}

export const routeKey = (route: { method: string; path: string }) =>
  `${route.method} ${route.path}`;

/** The rule for a route. A route without one stops the server from starting. */
export function ruleFor(
  rules: Rules,
  route: { method: string; path: string },
): Rule {
  const rule = rules[routeKey(route)];
  if (!rule) throw new Error(`${routeKey(route)} is not in authz.json`);
  return rule;
}

/** Throws when this caller may not use a route with this rule. */
export function assertAccess(rule: Rule, caller: Caller): void {
  if (!can(caller, rule.access)) {
    // The same words whatever is wrong, so nobody learns what was there.
    if (rule.access === "guest") {
      throw new Problem("unauthorized", "This link has ended");
    }
    throw caller.kind === "nobody"
      ? new Problem("unauthorized", "Sign in first")
      : new Problem("forbidden", "You are not allowed to do this");
  }
  if (rule.session && caller.kind === "user" && caller.via.type === "key") {
    throw new Problem("forbidden", "An API key can't do this");
  }
}
