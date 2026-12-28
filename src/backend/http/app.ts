import { version } from "../config.ts";
import path from "node:path";
import compression from "compression";
import express, {
  type ErrorRequestHandler,
  type Express,
  type RequestHandler,
} from "express";
import { z } from "zod";
import { log } from "../log.ts";
import type { Gate } from "../auth/gate.ts";
import { assertAccess, ruleFor, type Rules } from "./authz.ts";
import { Problem } from "./errors.ts";
import { securityHeaders } from "./headers.ts";
import { heavyLimit, looseLimit, strictLimit } from "./limits.ts";
import type { Route } from "./route.ts";

interface AppParts {
  routes: Route[];
  rules: Rules;
  gate: Gate;
  /** Folder of the built UI. */
  ui: string | null;
}

/** Parses what a caller sent and says in words what is wrong with it. */
function read(type: z.ZodType | undefined, value: unknown, where: string) {
  if (!type) return undefined;
  const result = type.safeParse(value);
  if (result.success) return result.data;
  const issue = result.error.issues[0];
  const at = [where, ...(issue?.path ?? [])].join(".");
  throw new Problem("bad_request", `${at}: ${issue?.message ?? "is wrong"}`);
}

function handler(route: Route, rules: Rules, gate: Gate) {
  const rule = ruleFor(rules, route);
  const handle: RequestHandler = async (req, res) => {
    const caller =
      rule.access === "guest"
        ? gate.identifyGuest(req, String(req.params.share))
        : gate.identify(req);
    assertAccess(rule, caller);
    const result = await route.handle({
      params: read(route.params, req.params, "path"),
      query: read(route.query, req.query, "query"),
      headers: read(route.headers, req.headers, "header"),
      body: read(route.body, req.body, "body"),
      caller,
      client: gate.client(req),
      req,
      res,
    });
    if (route.raw) return;
    if (route.response) res.json(route.response.parse(result));
    else res.status(204).end();
  };
  return handle;
}

const onError: ErrorRequestHandler = (error, req, res, _next) => {
  let problem: Problem;
  if (error instanceof Problem) {
    problem = error;
  } else if (error?.type === "entity.too.large") {
    problem = new Problem("too_large", "The request is too large");
  } else if (error?.expose && error.status < 500) {
    problem = new Problem("bad_request", "The request could not be read");
  } else {
    log.error("a request failed", {
      method: req.method,
      path: req.path,
      error,
    });
    problem = new Problem("internal", "Something went wrong on the server");
  }
  if (problem.retryAfterSeconds !== undefined && !res.headersSent) {
    res.set("Retry-After", String(problem.retryAfterSeconds));
  }
  if (res.headersSent) res.destroy();
  else res.status(problem.status).json({ error: problem.body });
};

export function createApp({ routes, rules, gate, ui }: AppParts): Express {
  const app = express();
  app.disable("x-powered-by");
  app.use(securityHeaders);
  app.use(looseLimit(gate));
  app.use(
    [
      "/api/v1/auth",
      "/api/v1/share-sessions",
      "/host/v1/join",
      "/host/v1/challenge",
      "/host/v1/session",
    ],
    strictLimit(gate),
  );
  app.use((req, _res, next) => {
    if (!["GET", "HEAD", "OPTIONS"].includes(req.method)) {
      gate.assertOwnPage(req);
    }
    next();
  });
  app.use("/api", (_req, res, next) => {
    // So a tool can say when it and the server don't fit.
    res.set("X-Freshboot-Version", version);
    res.set("Cache-Control", "no-store");
    next();
  });
  app.use(express.json({ limit: "1mb" }));
  const heavy = heavyLimit(gate);
  const small = compression();
  for (const route of routes) {
    const method = route.method.toLowerCase() as Lowercase<Route["method"]>;
    // Events and files go out as they are.
    const before = [
      ...(route.heavy ? [heavy] : []),
      ...(route.raw ? [] : [small]),
    ];
    app[method](route.path, ...before, handler(route, rules, gate));
  }
  app.use("/api", () => {
    throw new Problem("not_found", "There is no such route");
  });
  if (ui) {
    app.use(small);
    // Their names have a hash, so they never change.
    app.use(
      "/assets",
      express.static(path.join(ui, "assets"), {
        immutable: true,
        maxAge: "1y",
      }),
    );
    app.use(express.static(ui, { index: false }));
    app.use((req, res, next) => {
      // A missing file must stay a 404 and not become the page. The page of a
      // system only looks like a file, its id can have a dot.
      const file = path.extname(req.path) && !req.path.startsWith("/systems/");
      if (req.method !== "GET" || file) return next();
      res.set("Cache-Control", "no-cache");
      res.sendFile("index.html", { root: ui });
    });
  }
  app.use(() => {
    throw new Problem("not_found", "There is nothing here");
  });
  app.use(onError);
  return app;
}
