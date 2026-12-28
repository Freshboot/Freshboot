import { afterEach, expect, it, vi } from "vitest";
import { testServer } from "../lib/server.ts";

afterEach(() => void vi.useRealTimers());

async function start(more: object = {}) {
  const server = await testServer({ dev: false });
  const { headers, key } = await server.account("member");
  const { body } = await server.ask("POST /auth/tool-logins", {
    body: { computer: "laptop", ...more },
  });
  const request = `/auth/tool-logins/${body.code}`;
  const collect = () =>
    server.ask("POST /auth/tool-key", { body: { secret: body.secret } });
  return { server, headers, key, started: body, request, collect };
}

it("gives the tool a key after a person approved, and only once", async () => {
  const { server, headers, started, request, collect } = await start();
  expect(started.code).toMatch(/^[B-DF-HJ-NP-TV-XZ]{4}-[B-DF-HJ-NP-TV-XZ]{4}$/);
  expect((await collect()).body).toEqual({ state: "waiting", key: null });

  // Typed by hand it counts without the dash and in any case.
  const typed = started.code.replace("-", "").toLowerCase();
  const seen = await server.ask(`GET /auth/tool-logins/${typed}`, { headers });
  expect(seen.body).toMatchObject({
    computer: "laptop",
    role: "member",
    address: "127.0.0.1",
  });

  const yes = await server.ask(`POST ${request}`, {
    headers,
    body: { approve: true, days: 30 },
  });
  expect(yes.status).toBe(204);
  const { body } = await collect();
  expect(body.state).toBe("approved");
  const me = await server.ask("GET /auth", {
    headers: { Authorization: `Bearer ${body.key}` },
  });
  expect(me.body.me).toMatchObject({ role: "member", via: "key" });
  const { body: keys } = await server.ask("GET /keys", { headers });
  expect(keys.items[0]).toMatchObject({ name: "freshboot on laptop" });
  expect((await collect()).status).toBe(404);
});

it("says no when the person says no", async () => {
  const { server, headers, request, collect } = await start();
  await server.ask(`POST ${request}`, { headers, body: { approve: false } });
  expect((await collect()).body).toEqual({ state: "denied", key: null });
});

it("is not approved by a key, and not for more than asked", async () => {
  const { server, headers, key, request } = await start({ role: "viewer" });
  const byKey = await server.ask(`POST ${request}`, {
    headers: key.headers,
    body: { approve: true },
  });
  expect(byKey.status).toBe(403);
  const nobody = await server.ask(`GET ${request}`);
  expect(nobody.status).toBe(401);
  const seen = await server.ask(`GET ${request}`, { headers });
  expect(seen.body.role).toBe("viewer");
});

it("is over after ten minutes", async () => {
  const { server, headers, request, collect } = await start();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(Date.now() + 10 * 60_000 + 1);
  expect((await collect()).status).toBe(404);
  expect((await server.ask(`GET ${request}`, { headers })).status).toBe(404);
});

it("does not let one address fill the server", async () => {
  const { server } = await start();
  const ask = () =>
    server.ask("POST /auth/tool-logins", { body: { computer: "x" } });
  for (let i = 0; i < 9; i++) expect((await ask()).status).toBe(200);
  expect((await ask()).status).toBe(429);
});

it("counts a whole IPv6 network as one address", async () => {
  const server = await testServer({ dev: false, trustProxy: ["127.0.0.1"] });
  const ask = (address: string) =>
    server.ask("POST /auth/tool-logins", {
      headers: { "X-Forwarded-For": address },
      body: { computer: "x" },
    });
  for (let i = 1; i <= 10; i++) {
    expect((await ask(`2001:db8:1:2::${i}`)).status).toBe(200);
  }
  expect((await ask("2001:db8:1:2:3::1")).status).toBe(429);
  expect((await ask("2001:db8:1:3::1")).status).toBe(200);
});
