import { describe, expect, it } from "vitest";
import { createApp } from "../../http/app.ts";
import type { Role } from "../../../types/accounts.ts";
import type { Caller } from "../../auth/permissions.ts";
import { assertAccess, readRules, routeKey } from "../../http/authz.ts";
import { defineRoute } from "../../http/route.ts";
import { allRoutes, allSockets } from "../../http/routes.ts";
import { openGate, refusal, testServer } from "../lib/server.ts";

it("has one rule for every route and no rule for nothing", async () => {
  const { services } = await testServer();
  const rules = readRules();
  const routes = [...allRoutes(services, rules), ...allSockets(services)];
  expect(routes.map(routeKey).sort()).toEqual(Object.keys(rules).sort());
});

it("serves only routes from the list", async () => {
  const { services } = await testServer();
  const rules = readRules();
  const routes = allRoutes(services, rules);
  const app = createApp({ routes, rules, gate: openGate, ui: null });
  // What Express itself knows, so a route added past the list is found too.
  const served = app.router.stack.flatMap(({ route }) =>
    route
      ? route.stack.map(({ method }) =>
          routeKey({ method: method.toUpperCase(), path: route.path }),
        )
      : [],
  );
  expect([...new Set(served)].sort()).toEqual(routes.map(routeKey).sort());
});

it("does not start with a route that is not in authz.json", () => {
  const route = defineRoute({
    method: "GET",
    path: "/api/v1/forgotten",
    tag: "Test",
    summary: "Nobody wrote a rule for this",
    handle: () => {},
  });
  expect(() =>
    createApp({
      routes: [route],
      rules: readRules(),
      gate: openGate,
      ui: null,
    }),
  ).toThrow("GET /api/v1/forgotten is not in authz.json");
});

describe("access", () => {
  const user = (role: Role): Caller => ({
    kind: "user",
    id: "u",
    name: "U",
    role,
    via: { type: "session", id: "s" },
  });
  const host: Caller = { kind: "host", hostId: "builtin" };
  const guest: Caller = {
    kind: "guest",
    id: "g",
    share: "sh",
    name: "G",
    known: false,
  };
  const allowed = (access: Parameters<typeof assertAccess>[0]["access"]) =>
    [
      { kind: "nobody" } as const,
      host,
      guest,
      user("viewer"),
      user("member"),
      user("admin"),
    ]
      .filter((caller) => {
        try {
          assertAccess({ access }, caller);
          return true;
        } catch {
          return false;
        }
      })
      .map((caller) => ("role" in caller ? caller.role : caller.kind));

  it.each([
    ["public", ["nobody", "host", "guest", "viewer", "member", "admin"]],
    ["host", ["host"]],
    ["guest", ["guest"]],
    ["viewer", ["viewer", "member", "admin"]],
    ["member", ["member", "admin"]],
    ["admin", ["admin"]],
  ] as const)("%s", (access, who) => {
    expect(allowed(access)).toEqual(who);
  });
});

describe("without an account", () => {
  it("only public routes answer", async () => {
    const { url } = await testServer({ dev: false });
    const status = async (path: string) => (await fetch(url + path)).status;
    expect(await status("/api/v1/health")).toBe(200);
    expect(await status("/api/v1/openapi.json")).toBe(200);
    expect(await status("/api/v1/hosts")).toBe(401);
    expect(await status("/api/v1/events")).toBe(401);
  });

  it("sockets stay shut", async () => {
    const { ws } = await testServer({ dev: false });
    expect(await refusal(`${ws}/host/v1/control`)).toBe(401);
    expect(
      await refusal(`${ws}/host/v1/control`, { Authorization: "Bearer no" }),
    ).toBe(401);
    expect(await refusal(`${ws}/nothing`)).toBe(404);
  });
});

it("refuses a socket from another page", async () => {
  const { ws, services } = await testServer();
  const status = await refusal(`${ws}/host/v1/control`, {
    Authorization: `Bearer ${services.hostToken}`,
    Origin: "https://evil.example",
  });
  expect(status).toBe(403);
});
