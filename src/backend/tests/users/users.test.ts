import { expect, it } from "vitest";
import { PASSWORD, testServer } from "../lib/server.ts";

it("adds, changes and deletes accounts", async () => {
  const { ask, account, services } = await testServer({ dev: false });
  const { headers } = await account("admin");
  const add = (body: object) => ask("POST /users", { headers, body });
  const ada = {
    username: "ada",
    email: "ada@example.com",
    password: PASSWORD,
    role: "member",
  };
  const added = await add(ada);
  expect(added.status).toBe(200);
  expect(JSON.stringify(added.body)).not.toContain("argon2");
  const { id } = added.body;
  expect((await add({ ...ada, email: null })).status).toBe(409);
  expect(
    (await add({ ...ada, username: "ADA2", email: "ADA@example.com" })).status,
  ).toBe(409);
  expect((await add({ ...ada, username: "a b" })).status).toBe(400);
  expect(
    (await add({ ...ada, username: "bob", password: "password12" })).body,
  ).toMatchObject({ error: { code: "weak_password" } });

  const signIn = await ask("POST /auth/sign-in", { body: ada });
  const Cookie = signIn.cookie;
  expect((await ask("GET /systems", { headers: { Cookie } })).status).toBe(200);
  const sessions = await ask(`GET /users/${id}/sessions`, { headers });
  expect(sessions.body.items).toHaveLength(1);
  const disabled = await ask(`PATCH /users/${id}`, {
    headers,
    body: { disabled: true },
  });
  expect(disabled.body).toMatchObject({ disabled: true, username: "ada" });
  expect((await ask("GET /systems", { headers: { Cookie } })).status).toBe(401);

  expect((await ask(`DELETE /users/${id}`, { headers })).status).toBe(204);
  expect((await ask(`GET /users/${id}`, { headers })).status).toBe(404);
  // What the account did stays in the log.
  expect(services.audit.check().ok).toBe(true);
  expect(
    services.audit.list({ limit: 50, user: id }).items.length,
  ).toBeGreaterThan(0);
});

it("always keeps one admin", async () => {
  const { ask, account } = await testServer({ dev: false });
  const { headers, user } = await account("admin");
  const path = `/users/${user.id}`;
  const change = async (body: object) =>
    (await ask(`PATCH ${path}`, { headers, body })).status;
  expect(await change({ role: "member" })).toBe(409);
  expect(await change({ disabled: true })).toBe(409);
  expect((await ask(`DELETE ${path}`, { headers })).status).toBe(409);
  expect(await change({ email: "a@example.com" })).toBe(200);
  await account("admin", "second");
  expect(await change({ role: "member" })).toBe(200);
});

it("lets people change their email but not their role", async () => {
  const { ask, account } = await testServer({ dev: false });
  const { headers } = await account("viewer");
  const change = (body: object) => ask("PATCH /me", { headers, body });
  expect((await change({ email: "v@example.com" })).body.email).toBe(
    "v@example.com",
  );
  expect((await change({ role: "admin" })).status).toBe(400);
});
