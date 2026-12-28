import { afterEach, expect, it, vi } from "vitest";
import { codeAt, stepAt } from "../../auth/totp.ts";
import { PASSWORD, testServer, type TestServer } from "../lib/server.ts";

afterEach(() => {
  vi.useRealTimers();
});

/** The code for now, or some steps of 30 seconds away. */
const codeOf = (secret: string, away = 0) =>
  codeAt(secret, stepAt(Date.now()) + away);

/** Later, so the last code is used up and a new one is there. */
const later = (ms = 60_000) =>
  vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + ms });

const signIn = (server: TestServer, username = "ada", password = PASSWORD) =>
  server.ask("POST /auth/sign-in", { body: { username, password } });

/** Ada with two step codes. */
async function withCodes() {
  later(0); // The clock stands still, or a new code can come between two lines.
  const server = await testServer({ dev: false });
  const root = await server.account("admin", "root");
  const ada = await server.account("member", "ada");
  const { headers } = ada;
  const { ask } = server;
  const begun = await ask("POST /me/second-step/begin", {
    headers,
    body: { password: PASSWORD },
  });
  const { secret, ticket } = begun.body as Record<string, string>;
  const on = await ask("POST /me/second-step/turn-on", {
    headers,
    body: { ticket, code: codeOf(secret!) },
  });
  expect(on.status).toBe(200);
  return { ...server, server, root, ada, secret: secret!, on: on.body };
}

it("makes the codes of the RFC", () => {
  // "12345678901234567890" in base32, RFC 6238 appendix B with 6 digits.
  const secret = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
  expect(codeAt(secret, stepAt(59_000))).toBe("287082");
  expect(codeAt(secret, stepAt(1_111_111_109_000))).toBe("081804");
  expect(codeAt(secret, stepAt(20_000_000_000_000))).toBe("353130");
});

it("asks for a code that works once", async () => {
  const { server, ask, secret, services, ada } = await withCodes();
  expect(services.users.get(ada.user.id).secondStep).not.toContain(secret);

  const first = await signIn(server);
  expect(first.body).toEqual({ status: "code_needed" });
  const headers = { Cookie: first.cookie };
  // The first step alone opens nothing.
  expect((await ask("GET /systems", { headers })).status).toBe(401);
  expect((await ask("GET /auth", { headers })).body).toMatchObject({
    me: null,
    waiting: "code",
  });

  const send = (code: string) =>
    ask("POST /auth/second-step", { headers, body: { code } });
  // The one that turned it on is used up.
  expect((await send(codeOf(secret))).body.error.code).toBe("wrong_code");
  later();
  const code = codeOf(secret);
  const done = await send(` ${code.slice(0, 3)} ${code.slice(3)} `);
  expect(done.body).toMatchObject({ status: "signed_in" });
  const session = { headers: { Cookie: done.cookie } };
  expect((await ask("GET /systems", session)).status).toBe(200);
  expect((await send(code)).body.error.code).toBe("wrong_code");
  expect((await send(codeOf(secret, -1))).body.error.code).toBe("wrong_code");
});

it("takes each backup code once", async () => {
  const { server, ask, on, ada } = await withCodes();
  expect(on.codes).toHaveLength(10);
  const Cookie = (await signIn(server)).cookie;
  const send = (code: string) =>
    ask("POST /auth/second-step", { headers: { Cookie }, body: { code } });
  expect((await send(on.codes[0].toUpperCase())).status).toBe(200);
  expect((await send(on.codes[0])).body.error.code).toBe("wrong_code");
  const { headers } = ada;
  expect((await ask("GET /me/second-step", { headers })).body).toEqual({
    on: true,
    needed: false,
    backupCodesLeft: 9,
  });
  const fresh = await ask("POST /me/second-step/backup-codes", {
    headers,
    body: { code: on.codes[1] },
  });
  expect(fresh.body.codes).toHaveLength(10);
  expect((await send(on.codes[2])).status).toBe(422);
  expect((await send(fresh.body.codes[0])).status).toBe(200);
});

it("makes whoever guesses wait, also with the right password", async () => {
  const { server, ask, secret } = await withCodes();
  const guess = async (code: string) => {
    const { cookie } = await signIn(server);
    return ask("POST /auth/second-step", {
      headers: { Cookie: cookie },
      body: { code },
    });
  };
  later();
  const right = codeOf(secret);
  const wrong = right === "000000" ? "111111" : "000000";
  for (let n = 0; n < 5; n++) expect((await guess(wrong)).status).toBe(422);
  expect((await guess(right)).status).toBe(429);
  later(10_000);
  expect((await guess(codeOf(secret))).status).toBe(200);
});

it("forgets the first step when it is old, spent or not true any more", async () => {
  const { server, ask, services, ada, on } = await withCodes();
  const Cookie = (await signIn(server)).cookie;
  const send = (cookie = Cookie) =>
    ask("POST /auth/second-step", {
      headers: { Cookie: cookie },
      body: { code: on.codes[0] },
    });
  expect((await send(`${Cookie.slice(0, -4)}AAAA`)).status).toBe(401);
  expect((await send("freshboot_sign_in=v1.AAAA")).status).toBe(401);
  services.users.change(ada.user.id, { disabled: true });
  expect((await send()).status).toBe(401);
  services.users.change(ada.user.id, { disabled: false });
  const { passwordHash } = services.users.get(ada.user.id);
  services.users.setPassword(ada.user.id, "another");
  expect((await send()).status).toBe(401);
  services.users.setPassword(ada.user.id, passwordHash!);
  later(11 * 60_000);
  expect((await send()).status).toBe(401);
  vi.useRealTimers();
  expect((await send()).status).toBe(200);
});

it("lets nobody set it up or take it away with a stolen session", async () => {
  const { ask, ada, root, secret, on } = await withCodes();
  const { headers } = ada;
  const begin = (body: object, who: Record<string, string> = headers) =>
    ask("POST /me/second-step/begin", { headers: who, body });
  // Turning it on again would put in another phone.
  expect((await begin({ password: PASSWORD })).status).toBe(409);
  expect((await begin({}, root.headers)).body.error.code).toBe(
    "password_needed",
  );
  expect((await begin({ password: "no" }, root.headers)).body.error.code).toBe(
    "wrong_password",
  );
  // A ticket is for the one who asked for it.
  const { ticket, secret: own } = (
    await begin({ password: PASSWORD }, root.headers)
  ).body;
  const stolen = await ask("POST /me/second-step/turn-on", {
    headers,
    body: { ticket, code: codeOf(own) },
  });
  expect(stolen.status).toBe(400);
  const off = (code: string) =>
    ask("POST /me/second-step/turn-off", { headers, body: { code } });
  expect((await off(codeOf(secret))).status).toBe(422);
  expect((await off(on.codes[0])).body.secondStep).toBe(false);
  // API keys go around none of this.
  const key = root.key.headers;
  expect((await begin({ password: PASSWORD }, key)).status).toBe(403);
});

it("can be needed for a role, and is set up at the next sign in", async () => {
  const server = await testServer({ dev: false });
  const { ask } = server;
  const root = await server.account("admin", "root");
  const ada = await server.account("member", "ada");
  await ask("PATCH /settings", {
    headers: root.headers,
    body: { "auth.codeRoles": ["member"] },
  });
  // Who is signed in goes on, and so do API keys.
  for (const { headers } of [ada, ada.key]) {
    expect((await ask("GET /systems", { headers })).status).toBe(200);
  }
  expect((await signIn(server, "root")).body.status).toBe("signed_in");

  const first = await signIn(server);
  expect(first.body).toEqual({ status: "set_up_needed" });
  const headers = { Cookie: first.cookie };
  expect((await ask("GET /systems", { headers })).status).toBe(401);
  const code = { headers, body: { code: "123456" } };
  expect((await ask("POST /auth/second-step", code)).status).toBe(401);
  const { body } = await ask("POST /auth/second-step/begin", { headers });
  expect(body.address).toContain(`secret=${body.secret}`);
  const done = await ask("POST /auth/second-step/turn-on", {
    headers,
    body: { ticket: body.ticket, code: codeOf(body.secret) },
  });
  expect(done.body.codes).toHaveLength(10);
  const session = { headers: { Cookie: done.cookie } };
  expect((await ask("GET /auth", session)).body.me.user.secondStep).toBe(true);
  const off = await ask("POST /me/second-step/turn-off", {
    ...session,
    body: { code: done.body.codes[0] },
  });
  expect(off.status).toBe(403);
});

it("can be reset by an admin and by nobody else", async () => {
  const { server, ask, ada, root, services } = await withCodes();
  const reset = (who: { headers: Record<string, string> }) =>
    ask(`DELETE /users/${ada.user.id}/second-step`, { headers: who.headers });
  expect((await reset(ada)).status).toBe(403);
  expect((await reset(root)).body.secondStep).toBe(false);
  expect((await signIn(server)).body.status).toBe("signed_in");
  const { items } = services.audit.list({
    limit: 1,
    action: "account.second_step_reset",
  });
  expect(items[0]).toMatchObject({ username: "root", target: { name: "ada" } });
});

it("a new password does not take the second step away", async () => {
  const { server, ask, ada, root } = await withCodes();
  const { body } = await ask(`POST /users/${ada.user.id}/reset-link`, {
    headers: root.headers,
  });
  const password = "another good one";
  await ask("POST /auth/reset", {
    body: { token: body.link.split("#")[1], password },
  });
  const answer = await signIn(server, "ada", password);
  expect(answer.body.status).toBe("code_needed");
});
