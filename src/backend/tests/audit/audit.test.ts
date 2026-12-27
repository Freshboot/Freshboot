import { expect, it } from "vitest";
import { testServer } from "../lib/server.ts";

async function withEntries() {
  const server = await testServer({ dev: false });
  const { account, ask } = server;
  const admin = await account("admin");
  const { headers } = admin;
  for (const days of [3, 4, 5]) {
    await ask("PATCH /settings", {
      headers,
      body: { "sessions.idleDays": days },
    });
  }
  await ask("POST /invites", { headers, body: { role: "viewer" } });
  await ask("POST /auth/sign-in", {
    body: { username: "admin", password: "wrong password" },
  });
  return { ...server, admin, headers };
}

it("says who did what and finds it", async () => {
  const { ask, admin, headers } = await withEntries();
  const list = async (query = "") =>
    (await ask(`GET /audit?${query}`, { headers })).body;
  const all = await list();
  expect(all.items).toHaveLength(5);
  expect(all.items[0]).toMatchObject({
    action: "session.started",
    ok: false,
    userId: null,
    via: "signed_out",
    address: "127.0.0.1",
    target: { type: "account", id: admin.user.id, name: "admin" },
  });
  expect(all.items[2]).toMatchObject({
    action: "settings.changed",
    username: "admin",
    via: "session",
    details: { "sessions.idleDays": 5 },
  });
  expect((await list("action=settings.changed")).items).toHaveLength(3);
  expect((await list(`user=${admin.user.id}`)).items).toHaveLength(4);
  expect((await list(`target=${admin.user.id}`)).items).toHaveLength(1);
  expect((await list("ok=false")).items).toHaveLength(1);
  expect((await list("from=2999-01-01T00:00:00Z")).items).toEqual([]);
  expect((await list("to=2999-01-01T00:00:00%2B02:00")).items).toHaveLength(5);
  const page = await list("limit=2");
  const next = await list(`limit=3&cursor=${page.next}`);
  expect([...page.items, ...next.items]).toEqual(all.items);
  expect(next.next).toBeNull();
  // The invite itself is not in the log.
  expect(JSON.stringify(all)).not.toContain("#");
});

it("can only grow, and a change shows", async () => {
  const { services } = await withEntries();
  const { audit, db } = services;
  const run = (sql: string) => db.$client.exec(sql);
  expect(audit.check()).toMatchObject({ ok: true, checked: 5, brokenAt: null });
  expect(() => run("UPDATE audit_log SET username = 'eve'")).toThrow(
    "can only grow",
  );
  expect(() => run("DELETE FROM audit_log")).toThrow("can only grow");

  // Somebody with the file can take that away, but not make it fit again.
  run("DROP TRIGGER audit_log_no_update; DROP TRIGGER audit_log_no_delete;");
  run("SAVEPOINT s; UPDATE audit_log SET username = 'eve' WHERE id = 2");
  expect(audit.check()).toMatchObject({ ok: false, brokenAt: 2 });
  run("ROLLBACK TO s; DELETE FROM audit_log WHERE id = 3");
  expect(audit.check()).toMatchObject({ ok: false, brokenAt: 3 });
  run("ROLLBACK TO s; DELETE FROM audit_log WHERE id = 5");
  expect(audit.check()).toMatchObject({ ok: false, brokenAt: 5 });
  run("ROLLBACK TO s; RELEASE s");
  expect(audit.check().ok).toBe(true);
});
