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

it("gives everything that fits as a file", async () => {
  const { url, headers } = await withEntries();
  const get = async (query: string) => {
    const answer = await fetch(`${url}/api/v1/audit/export?${query}`, {
      headers,
    });
    return {
      type: answer.headers.get("Content-Type"),
      text: await answer.text(),
    };
  };
  const lines = await get("format=jsonl&action=settings.changed");
  const entries = lines.text.trim().split("\n");
  expect(lines.type).toContain("application/jsonl");
  expect(entries).toHaveLength(3);
  expect(JSON.parse(entries[0]!)).toMatchObject({
    id: 1,
    hash: expect.stringMatching(/^[0-9a-f]{64}$/),
    details: { "sessions.idleDays": 3 },
  });
  const csv = await get("format=csv");
  const rows = csv.text.trim().split("\r\n");
  expect(csv.type).toContain("text/csv");
  // The heading, five entries and both exports.
  expect(rows).toHaveLength(8);
  expect(rows[1]).toContain('"{""sessions.idleDays"":3}"');
});

it("does not let a name become a formula in a spreadsheet", async () => {
  const { services, url, account } = await testServer({ dev: false });
  const { headers } = await account("admin");
  services.audit.write(
    { caller: { kind: "command" }, client: null },
    {
      action: "test.deleted",
      target: { type: "test", id: "t_1", name: '=HYPERLINK("x")' },
    },
  );
  const answer = await fetch(`${url}/api/v1/audit/export?format=csv`, {
    headers,
  });
  expect(await answer.text()).toContain(`"'=HYPERLINK(""x"")"`);
});

it("forgets what is old and can still be checked", async () => {
  const { services } = await withEntries();
  const { audit, db } = services;
  const run = (sql: string) => db.$client.exec(sql);
  const now = new Date();
  audit.trim(new Date(now.getTime() - 60_000));
  expect(audit.check()).toMatchObject({ ok: true, checked: 5, from: 1 });

  const [, , third] = audit.list({ limit: 5 }).items;
  // Two entries can have the same time, then both stay or both go.
  audit.trim(new Date(Date.parse(third!.time) + 1));
  const { items } = audit.list({ limit: 50 });
  expect(items[0]).toMatchObject({ action: "audit.trimmed", via: "command" });
  const oldest = items.at(-1)!.id;
  expect(oldest).toBeGreaterThan(3);
  expect(audit.check()).toEqual({
    ok: true,
    checked: items.length,
    from: oldest,
    brokenAt: null,
    head: expect.any(String),
  });
  // What is left still can't be deleted, and a hole shows.
  expect(() => run("DELETE FROM audit_log")).toThrow("can only grow");
  audit.trim(new Date(Date.now() + 60_000));
  expect(audit.list({ limit: 50 }).items).toHaveLength(1);
  expect(audit.check()).toMatchObject({ ok: true, checked: 1 });
  run("UPDATE audit_start SET id = id - 1");
  expect(audit.check().ok).toBe(false);
});
