import type { Request, Response } from "express";
import type { z } from "zod";
import { Problem } from "./errors.ts";
import type { Caller } from "../auth/permissions.ts";
import type { Client } from "./addresses.ts";

type Shape = z.ZodObject;
type Maybe<T extends z.ZodType | undefined> = T extends z.ZodType
  ? z.output<T>
  : undefined;

interface Context<P, Q, B, H> {
  params: P;
  query: Q;
  headers: H;
  body: B;
  caller: Caller;
  /** Where the request comes from. */
  client: Client;
  req: Request;
  res: Response;
}

interface RouteDescription {
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  /** Starts with /api/v1. Parts from the caller look like :id. */
  path: string;
  /** Groups the routes in the API description. */
  tag: string;
  /** One line that says what it does. */
  summary: string;
  description?: string;
  /** The content type when the handler writes the answer itself. */
  raw?: string;
  /** The content type when the handler reads the body itself. */
  rawBody?: string;
  /** Each call costs a lot, so there is a lower limit on them. */
  heavy?: boolean;
  /** The same for only some calls, told from the body. */
  heavyIf?: (body: unknown) => boolean;
  /**
   * For the API description, where the shape alone makes an example that reads
   * wrong or that the server would turn down.
   */
  example?: {
    params?: Record<string, string>;
    query?: Record<string, unknown>;
    headers?: Record<string, string>;
    body?: unknown;
    response?: unknown;
  };
}

/**
 * One route: what goes in, what comes out and what it does. The API
 * description is made from it. Who may call it is in authz.json.
 */
export interface Route extends RouteDescription {
  params?: Shape;
  query?: Shape;
  /** Request headers it reads, with names in lower case. */
  headers?: Shape;
  body?: z.ZodType;
  /** Without one the answer is an empty 204. */
  response?: z.ZodType;
  handle(context: Context<unknown, unknown, unknown, unknown>): unknown;
}

/**
 * Checks the types of a route. What comes back from handle is parsed with
 * `response`, so a field that is not in it never leaves the server.
 */
export function defineRoute<
  P extends Shape | undefined = undefined,
  Q extends Shape | undefined = undefined,
  B extends z.ZodType | undefined = undefined,
  R extends z.ZodType | undefined = undefined,
  H extends Shape | undefined = undefined,
>(
  route: RouteDescription & {
    params?: P;
    query?: Q;
    headers?: H;
    body?: B;
    response?: R;
    handle(
      context: Context<Maybe<P>, Maybe<Q>, Maybe<B>, Maybe<H>>,
    ): R extends z.ZodType
      ? z.input<R> | Promise<z.input<R>>
      : void | Promise<void>;
  },
): Route {
  return route as Route;
}

/** Parses what a caller sent and says in words what is wrong with it. */
export function read(
  type: z.ZodType | undefined,
  value: unknown,
  where: string,
) {
  if (!type) return undefined;
  const result = type.safeParse(value);
  if (result.success) return result.data;
  const issue = result.error.issues[0];
  const at = [where, ...(issue?.path ?? [])].join(".");
  throw new Problem("bad_request", `${at}: ${issue?.message ?? "is wrong"}`);
}
