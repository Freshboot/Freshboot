import type { Request, Response } from "express";
import type { Caller } from "../auth/permissions.ts";
import type { Client } from "../http/addresses.ts";
import { assertAccess, ruleFor, type Rules } from "../http/authz.ts";
import { read, type Route } from "../http/route.ts";

interface Input {
  params?: Record<string, string>;
  query?: Record<string, unknown>;
  body?: unknown;
}

export type Api = <T = void>(route: string, input?: Input) => Promise<T>;

/**
 * Calls a route of the API as one caller, without a request over the network.
 * Rights, checks and the audit log are those of the route.
 */
export function apiFor(
  routes: Route[],
  rules: Rules,
  caller: Caller,
  client: Client,
): Api {
  return async <T>(key: string, input: Input = {}) => {
    const route = routes.find(
      ({ method, path }) => `${method} ${path}` === key,
    );
    if (!route) throw new Error(`There is no route ${key}`);
    assertAccess(ruleFor(rules, route), caller);
    // Only for an answer with 202, which a route sets on it.
    const res = { status: () => res };
    const result = await route.handle({
      params: read(route.params, input.params ?? {}, "path"),
      query: read(route.query, input.query ?? {}, "query"),
      headers: read(route.headers, {}, "header"),
      body: read(route.body, input.body ?? {}, "body"),
      caller,
      client,
      req: { headers: {} } as Request,
      res: res as unknown as Response,
    });
    return (route.response ? route.response.parse(result) : undefined) as T;
  };
}
