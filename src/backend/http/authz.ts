import type { IncomingMessage } from "node:http";
import { z } from "zod";
import { readRootFile } from "../config.ts";
import { Problem } from "./errors.ts";

/** Each role can do what the ones before it can. */
const roles = ["viewer", "member", "admin"] as const;
export type Role = (typeof roles)[number];

/** Who is asking. */
export type Caller =
  | { kind: "nobody" }
  | { kind: "host"; hostId: string }
  | { kind: "user"; id: string; name: string; role: Role };

export type Identify = (request: IncomingMessage) => Promise<Caller>;

const Rule = z.strictObject({
  /**
   * "public" is everyone, "host" a connected host, and a role is everyone with
   * at least that role.
   */
  access: z.enum(["public", "host", ...roles]),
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
  if (rule.access === "public") return;
  if (caller.kind === "nobody") {
    throw new Problem("unauthorized", "Sign in first");
  }
  const allowed =
    rule.access === "host"
      ? caller.kind === "host"
      : caller.kind === "user" &&
        roles.indexOf(caller.role) >= roles.indexOf(rule.access);
  if (!allowed)
    throw new Problem("forbidden", "You are not allowed to do this");
}
