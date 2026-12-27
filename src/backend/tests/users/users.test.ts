import { expect, it } from "vitest";
import { PASSWORD, testServer } from "../lib/server.ts";
import { person, playHost } from "../lib/machines.ts";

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

it("lets the admin choose what happens to the things of an account", async () => {
  const server = await testServer({ dev: false });
  await playHost().connect(server);
  const admin = person(server, (await server.account("admin")).headers);
  const heir = (await server.account("member", "heir")).user.id;
  const viewer = (await server.account("viewer", "viewer")).user.id;
  const { services } = server;
  /** Somebody with one app and one open test. */
  const leaver = async (name: string) => {
    const { headers, user } = await server.account("member", name);
    const test = await person(server, headers).open();
    const app = `a_${name}`;
    services.db.$client
      .prepare(
        "INSERT INTO apps (id, name, private, key, owner_id, created_at) VALUES (?, ?, 0, ?, ?, ?)",
      )
      .run(app, name, name, user.id, new Date().toISOString());
    expect(await admin.must(`GET /users/${user.id}/things`)).toEqual({
      apps: 1,
      tests: 1,
    });
    return { id: user.id, app, test: test.id };
  };
  const left = async ({ app, test }: { app: string; test: string }) => {
    const [a, t] = [
      await admin.ask(`GET /apps/${app}`),
      await admin.ask(`GET /tests/${test}`),
    ];
    return {
      app: a.status === 404 ? "gone" : (a.body.owner?.id ?? null),
      test: t.status === 404 ? "gone" : (t.body.owner?.id ?? null),
      ended: t.body.endedAt !== null,
    };
  };

  const kept = await leaver("ann");
  await admin.must(`DELETE /users/${kept.id}`);
  expect(await left(kept)).toEqual({ app: null, test: null, ended: true });

  const given = await leaver("ben");
  for (const to of [viewer, given.id, "u_none"]) {
    const answer = await admin.ask(
      `DELETE /users/${given.id}?things=give&to=${to}`,
    );
    expect(answer.status, to).toBe(400);
  }
  await admin.must(`DELETE /users/${given.id}?things=give&to=${heir}`);
  expect(await left(given)).toEqual({ app: heir, test: heir, ended: false });

  const deleted = await leaver("cat");
  await admin.must(`DELETE /users/${deleted.id}?things=delete`);
  expect(await left(deleted)).toMatchObject({ app: "gone", test: "gone" });
});
