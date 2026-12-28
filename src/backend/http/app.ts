import { version } from "../config.ts";
import path from "node:path";
import compression from "compression";
import express, {
  type ErrorRequestHandler,
  type Express,
  type RequestHandler,
} from "express";
import { log } from "../log.ts";
import type { Gate } from "../auth/gate.ts";
import { assertAccess, ruleFor, type Rules } from "./authz.ts";
import { Problem } from "./errors.ts";
import { securityHeaders } from "./headers.ts";
import { heavyLimit, looseLimit, strictLimit } from "./limits.ts";
import { read, type Route } from "./route.ts";

interface AppParts {
  routes: Route[];
  rules: Rules;
  gate: Gate;
  /** Folder of the built UI. */
  ui: string | null;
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
  } else if (error?.status === 404) {
    // A recording that just began has no file yet.
    problem = new Problem("not_found", "There is no such file");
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
  // MCP clients look for it when they are not signed in.
  if (req.path === "/mcp" && problem.status === 401 && !res.headersSent) {
    res.set("WWW-Authenticate", "Bearer");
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
    const { heavyIf } = route;
    const before: RequestHandler[] = route.heavy ? [heavy] : [];
    if (heavyIf) {
      before.push((req, res, next) =>
        heavyIf(req.body) ? heavy(req, res, next) : next(),
      );
    }
    // Events and files go out as they are.
    if (!route.raw) before.push(small);
    app[method](route.path, ...before, handler(route, rules, gate));
  }
  app.use("/api", () => {
    throw new Problem("not_found", "There is no such route");
  });
  // It has no sessions, so there is nothing to GET or to DELETE.
  app.use((req, res, next) => {
    if (req.path !== "/mcp") return next();
    res.set("Allow", "POST");
    res.status(405).end();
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
