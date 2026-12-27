import { afterEach, expect, it, vi } from "vitest";
import { Waits } from "../../auth/waits.ts";
import {
  assertGoodPassword,
  hashPassword,
  verifyPassword,
} from "../../auth/passwords.ts";
import { PASSWORD, testServer } from "../lib/server.ts";

const DAY = 24 * 60 * 60_000;
const newAccount = { username: "Ada", password: PASSWORD };

/** Moves the clock, but leaves timers alone. */
function later(ms: number) {
  vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + ms });
}
afterEach(() => void vi.useRealTimers());

it("makes the first account an admin, and the next one needs an invite", async () => {
  const { ask, services } = await testServer({ dev: false });
  expect((await ask("GET /auth")).body).toMatchObject({
    setup: true,
    me: null,
  });

  const both = await Promise.all([
    ask("POST /auth/setup", { body: newAccount }),
    ask("POST /auth/setup", { body: { ...newAccount, username: "Eve" } }),
  ]);
  expect(both.map(({ status }) => status).sort()).toEqual([200, 409]);
  const first = both.find(({ status }) => status === 200);
  const Cookie = first?.cookie ?? "";
  expect(first?.body).toMatchObject({
    status: "signed_in",
    user: { role: "admin" },
  });
  expect((await ask("GET /auth", { headers: { Cookie } })).body).toMatchObject({
    setup: false,
    me: { role: "admin", via: "session" },
  });
  const again = await ask("POST /auth/setup", {
    body: { ...newAccount, username: "Bob" },
  });
  expect(again.status).toBe(409);
  expect(services.users.list()).toHaveLength(1);

  const invite = await ask("POST /invites", {
    headers: { Cookie },
    body: { role: "member" },
  });
  const [path, token] = invite.body.link.split("#");
  expect(path).toBe("/invite");
  expect((await ask("POST /auth/link", { body: { token } })).body).toEqual({
    kind: "invite",
    role: "member",
    expiresAt: invite.body.expiresAt,
  });
  const taken = await ask("POST /auth/invite", {
    body: {
      ...both[0].body?.user,
      ...newAccount,
      username: services.users.list()[0]?.username.toUpperCase(),
      token,
    },
  });
  expect(taken.status).toBe(409);

  // Two at once can't both use it.
  const joined = await Promise.all(
    ["bob", "mallory"].map((username) =>
      ask("POST /auth/invite", { body: { ...newAccount, username, token } }),
    ),
  );
  expect(joined.map(({ status }) => status).sort()).toEqual([200, 422]);
  expect(joined.find(({ status }) => status === 200)?.body.user.role).toBe(
    "member",
  );
  const reuse = await ask("POST /auth/invite", {
    body: { ...newAccount, username: "eve2", token },
  });
  expect(reuse.body.error.code).toBe("link_not_valid");
  expect(services.users.list()).toHaveLength(2);
});

it("ends invites that are old or deleted", async () => {
  const { ask, account } = await testServer({ dev: false });
  const { headers } = await account("admin");
  const make = async () => {
    const { body } = await ask("POST /invites", {
      headers,
      body: { role: "viewer", expiresInDays: 1 },
    });
    return { id: body.invite.id, token: body.link.split("#")[1] };
  };
  const [deleted, old] = [await make(), await make()];
  expect((await ask(`DELETE /invites/${deleted.id}`, { headers })).status).toBe(
    204,
  );
  const check = async (token: string) =>
    (await ask("POST /auth/link", { body: { token } })).status;
  expect(await check(deleted.token)).toBe(422);
  expect(await check(old.token)).toBe(200);
  later(DAY + 1000);
  expect(await check(old.token)).toBe(422);
  expect((await ask("GET /invites", { headers })).body.items).toEqual([]);
});

it("signs in and out", async () => {
  const { ask, account, services } = await testServer({ dev: false });
  await account("member", "Ada");
  const signIn = await ask("POST /auth/sign-in", {
    body: { username: "ada", password: PASSWORD },
  });
  const flags = signIn.headers.get("set-cookie") ?? "";
  expect(flags).toMatch(/^freshboot_session=[\w-]{43}; /);
  expect(flags).toContain("HttpOnly");
  expect(flags).toContain("SameSite=Lax");
  expect(flags).not.toContain("Secure");
  const headers = { Cookie: signIn.cookie };
  expect((await ask("GET /systems", { headers })).status).toBe(200);

  // The database has no token somebody could use.
  const { tokenHash } = services.db.$client
    .prepare("SELECT token_hash AS tokenHash FROM sessions ORDER BY rowid DESC")
    .get() as { tokenHash: string };
  expect(signIn.cookie).not.toContain(tokenHash);
  const stolen = { Cookie: `freshboot_session=${tokenHash}` };
  expect((await ask("GET /systems", { headers: stolen })).status).toBe(401);

  const out = await ask("POST /auth/sign-out", { headers });
  expect(out.cookie).toBe("freshboot_session=");
  expect((await ask("GET /systems", { headers })).status).toBe(401);
});

it("answers the same for a wrong password, name and disabled account", async () => {
  const { ask, account, services } = await testServer({ dev: false });
  await account("member", "ada");
  const { user } = await account("member", "bob");
  services.users.change(user.id, { disabled: true });
  const cases = {
    wrong: { username: "ada", password: "wrong password" },
    unknown: { username: "nobody", password: PASSWORD },
    disabled: { username: "bob", password: PASSWORD },
  };
  const answers = [];
  for (const body of Object.values(cases)) {
    const { status, body: answer } = await ask("POST /auth/sign-in", { body });
    answers.push({ status, answer });
  }
  expect(answers[0]).toMatchObject({
    status: 401,
    answer: { error: { code: "unauthorized" } },
  });
  expect(answers[1]).toEqual(answers[0]);
  expect(answers[2]).toEqual(answers[0]);
  // The typed name is not in the log, it could be a password.
  expect(JSON.stringify(services.audit.list({ limit: 50 }))).not.toContain(
    "nobody",
  );
});

it("takes as long for an unknown account as for a known one", async () => {
  const hash = await hashPassword(PASSWORD);
  const time = async (stored: string | null) => {
    const start = performance.now();
    await verifyPassword("wrong password", stored);
    return performance.now() - start;
  };
  await time(hash);
  let [known, unknown] = [0, 0];
  // In turns, so a busy computer slows down both.
  for (let i = 0; i < 5; i++) {
    known += await time(hash);
    unknown += await time(null);
  }
  expect(unknown).toBeGreaterThan(known / 3);
  expect(unknown).toBeLessThan(known * 3);
}, 30_000);

it("makes guessing slower and slower", async () => {
  const { ask, account } = await testServer({ dev: false });
  await account("member", "ada");
  const attempt = (password: string, username = "ada") =>
    ask("POST /auth/sign-in", { body: { username, password } });
  // All at once, so none may slip through while others are checked.
  const many = await Promise.all(
    Array.from({ length: 12 }, () => attempt("wrong password")),
  );
  const count = (status: number) =>
    many.filter((answer) => answer.status === status).length;
  expect([count(401), count(429)]).toEqual([5, 7]);

  const right = await attempt(PASSWORD);
  expect(right.status).toBe(429);
  expect(Number(right.headers.get("retry-after"))).toBeGreaterThan(0);
  expect((await attempt("x", "ADA")).status).toBe(429);
  expect((await attempt("x", "other")).status).toBe(401);

  later(6000);
  expect((await attempt(PASSWORD)).status).toBe(200);
  expect((await attempt("wrong password")).status).toBe(401);
});

it("doubles the wait and forgets after a while", () => {
  vi.useFakeTimers();
  const waits = new Waits({ free: 2, firstMs: 1000, maxMs: 3000 });
  const wait = () => {
    try {
      waits.take("a");
      return 0;
    } catch (error) {
      return (error as { retryAfterSeconds: number }).retryAfterSeconds;
    }
  };
  expect([wait(), wait(), wait()]).toEqual([0, 0, 1]);
  vi.advanceTimersByTime(1000);
  expect([wait(), wait()]).toEqual([0, 2]);
  vi.advanceTimersByTime(2000);
  expect([wait(), wait()]).toEqual([0, 3]);
  vi.advanceTimersByTime(2 * 60 * 60_000);
  expect([wait(), wait(), wait()]).toEqual([0, 0, 1]);
});

it("ends sessions nobody uses and old ones", async () => {
  const { ask, account, services } = await testServer({ dev: false });
  const { headers, signIn } = await account("admin");
  const status = async (which = headers) =>
    (await ask("GET /settings", { headers: which })).status;
  later(6 * DAY);
  expect(await status()).toBe(200);
  later(6 * DAY);
  expect(await status()).toBe(200);
  const idle = signIn().headers;
  later(8 * DAY);
  expect(await status(idle)).toBe(401);
  expect(await status()).toBe(401);

  const busy = signIn().headers;
  for (let day = 0; day < 29; day += 5) {
    expect(await status(busy)).toBe(200);
    later(5 * DAY);
  }
  expect(await status(busy)).toBe(401);
  services.sessions.clean();
  expect(
    services.db.$client.prepare("SELECT count(*) AS n FROM sessions").get(),
  ).toEqual({ n: 0 });
});

it("lists sessions and ends one, only your own", async () => {
  const { ask, account } = await testServer({ dev: false });
  const ada = await account("viewer", "ada");
  const eve = await account("viewer", "eve");
  const other = ada.signIn();
  const { body } = await ask("GET /me/sessions", { headers: ada.headers });
  expect(body.items).toHaveLength(2);
  expect(
    body.items.find(({ current }: { current: boolean }) => current).id,
  ).toBe(ada.sessionId);
  expect(JSON.stringify(body)).not.toContain("oken");

  const end = `DELETE /me/sessions/${other.sessionId}`;
  expect((await ask(end, { headers: eve.headers })).status).toBe(404);
  expect((await ask(end, { headers: ada.headers })).status).toBe(204);
  expect((await ask("GET /systems", { headers: other.headers })).status).toBe(
    401,
  );
});

it("changes a password and signs out everywhere else", async () => {
  const { ask, account } = await testServer({ dev: false });
  const { headers, signIn } = await account("viewer", "ada");
  const other = signIn();
  const change = (current: string, password: string) =>
    ask("POST /me/password", { headers, body: { current, password } });
  expect(
    (await change("wrong password", "another good one")).body,
  ).toMatchObject({ error: { code: "wrong_password" } });
  expect((await change(PASSWORD, "short")).status).toBe(400);
  expect((await change(PASSWORD, "password123")).status).toBe(422);
  expect((await change(PASSWORD, "another good one")).status).toBe(204);
  expect((await ask("GET /systems", { headers })).status).toBe(200);
  expect((await ask("GET /systems", { headers: other.headers })).status).toBe(
    401,
  );
  const signInWith = async (password: string) =>
    (await ask("POST /auth/sign-in", { body: { username: "ada", password } }))
      .status;
  expect(await signInWith(PASSWORD)).toBe(401);
  expect(await signInWith("another good one")).toBe(200);
});

it("resets a password with a link that works once", async () => {
  const { ask, account } = await testServer({ dev: false });
  const admin = await account("admin");
  const ada = await account("member", "ada");
  const link = async () => {
    const { body } = await ask(`POST /users/${ada.user.id}/reset-link`, {
      headers: admin.headers,
    });
    return body.link.split("#")[1];
  };
  const [old, token] = [await link(), await link()];
  const reset = (token: string) =>
    ask("POST /auth/reset", { body: { token, password: "another good one" } });
  expect((await reset(old)).status).toBe(422);
  expect(
    (await ask("POST /auth/link", { body: { token } })).body,
  ).toMatchObject({ kind: "reset", username: "ada" });
  // A link for a password is no invite.
  const wrong = await ask("POST /auth/invite", {
    body: { ...newAccount, username: "eve", token },
  });
  expect(wrong.status).toBe(422);
  expect((await reset(token)).status).toBe(204);
  expect((await reset(token)).status).toBe(422);
  expect((await ask("GET /systems", { headers: ada.headers })).status).toBe(
    401,
  );
  const signIn = await ask("POST /auth/sign-in", {
    body: { username: "ada", password: "another good one" },
  });
  expect(signIn.status).toBe(200);
});

it("turns down easy passwords", () => {
  for (const password of [
    "password123",
    "aaaaaaaaaaaa",
    "1234567890",
    "Qwertyuiop1",
    "my-lovelace-1",
  ]) {
    expect(() => assertGoodPassword(password, "lovelace")).toThrow("password");
  }
  assertGoodPassword(PASSWORD, "lovelace");
});

it("never mixes up hashes", async () => {
  const [a, b] = [await hashPassword("one"), await hashPassword("one")];
  expect(a).not.toBe(b);
  expect(a).toMatch(/^\$argon2id\$v=19\$m=65536,t=3,p=1\$/);
  expect(await verifyPassword("one", a)).toBe(true);
  expect(await verifyPassword("two", a)).toBe(false);
  await expect(verifyPassword("one", "nonsense")).rejects.toThrow();
});
