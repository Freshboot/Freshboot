import { expect, it, onTestFinished } from "vitest";
import { hashPassword } from "../../auth/passwords.ts";
import { groupsOf, roleOf, usernameOf } from "../../sso/claims.ts";
import { startProvider, visit } from "../lib/provider.ts";
import { PASSWORD, testServer } from "../lib/server.ts";

type Headers = Record<string, string>;

async function testProvider() {
  const provider = await startProvider();
  onTestFinished(provider.close);
  return provider;
}

/** A server that knows a provider, and a browser for it. */
async function start(options: object = {}) {
  const server = await testServer({ dev: false });
  const { ask, url } = server;
  const root = await server.account("admin", "root");
  const save = (more: object, provider = main, id = "main") =>
    ask(`PUT /sso/providers/${id}`, {
      headers: root.headers,
      body: { ...provider.settings, ...options, ...more },
    });
  const main = await testProvider();
  expect((await save({ createAccounts: true })).status).toBe(200);

  /** Goes there. Nothing came back yet. */
  const leave = async (id = "main") => {
    const { body, cookie } = await ask(`POST /auth/sso/${id}`);
    return { back: await visit(body.address), cookie };
  };
  const arrive = async (back: URL, headers: Headers) => {
    const answer = await fetch(back, { redirect: "manual", headers });
    const cookies = answer.headers.getSetCookie();
    const session = cookies.find((one) => /^freshboot_session=./.test(one));
    return {
      to: answer.headers.get("Location"),
      cookies,
      headers: session ? { Cookie: session.split(";")[0]! } : null,
    };
  };
  const signIn = async (id = "main") => {
    const { back, cookie } = await leave(id);
    return arrive(back, { Cookie: cookie });
  };
  const me = async (headers: Headers | null) =>
    (await ask("GET /auth", { headers: headers ?? {} })).body.me?.user;
  const why = () =>
    server.services.audit.list({ limit: 1, ok: false }).items[0]?.details;
  return {
    ...{ ...server, server, url, root, main, save, leave, arrive },
    ...{ signIn, me, why },
  };
}

it("makes an account and finds it again by the subject", async () => {
  const { signIn, me, main, ask, root } = await start();
  main.state.person = {
    sub: "42",
    preferred_username: "Ada Lovelace",
    email: "ada@example.com",
    email_verified: true,
  };
  const first = await signIn();
  expect(first.to).toBe("/");
  const user = await me(first.headers);
  expect(user).toMatchObject({
    username: "Ada-Lovelace",
    email: "ada@example.com",
    role: "viewer",
    password: false,
  });
  main.state.person = { sub: "42", preferred_username: "somebody" };
  expect((await me((await signIn()).headers)).id).toBe(user.id);
  const linked = await ask(`GET /users/${user.id}/sso`, {
    headers: root.headers,
  });
  expect(linked.body.items).toMatchObject([{ provider: "main" }]);
  // It is the only way in, and there is no password to type.
  const gone = await ask("DELETE /me/sso/main", { headers: first.headers! });
  expect(gone.status).toBe(409);
});

it("never gets into an account by its email or name", async () => {
  const { signIn, me, main, save, server, why } = await start();
  const { users } = server.services;
  const victim = users.create({
    username: "ada",
    email: "ada@example.com",
    role: "admin",
    passwordHash: await hashPassword(PASSWORD),
  });
  const other = await testProvider();
  await save({ createAccounts: true }, other, "other");

  // Not checked by the provider: another account, without the email.
  for (const [provider, id] of [
    [main, "main"],
    [other, "other"],
  ] as const) {
    provider.state.person = {
      sub: "evil",
      preferred_username: "ada",
      email: "ADA@example.com",
      email_verified: false,
    };
    const user = await me((await signIn(id)).headers);
    expect(user.id).not.toBe(victim.id);
    expect(user).toMatchObject({ email: null, role: "viewer" });
    expect(user.username).toMatch(/^ada-\d$/);
  }
  // Checked: still not theirs, they have to link it while signed in.
  main.state.person = {
    sub: "real",
    email: "ada@example.com",
    email_verified: true,
  };
  const refused = await signIn();
  expect(refused).toMatchObject({ to: "/?sso=email_taken", headers: null });
  expect(why()).toMatchObject({ reason: "email_taken" });

  // The same subject at another provider is somebody else.
  main.state.person = { sub: "7" };
  other.state.person = { sub: "7" };
  const [a, b] = [await signIn("main"), await signIn("other")];
  expect((await me(a.headers)).id).not.toBe((await me(b.headers)).id);
});

it("takes every answer once, in the browser that asked", async () => {
  const { leave, arrive, main, why, me } = await start();
  main.state.person = { sub: "1" };
  const { back, cookie } = await leave();
  // Another browser, like a victim who gets the link of an attacker.
  expect((await arrive(back, {})).to).toBe("/?sso=expired");
  const attacker = await leave();
  expect((await arrive(attacker.back, { Cookie: cookie })).to).toBe(
    "/?sso=expired",
  );
  const changed = new URL(back);
  changed.searchParams.set("state", "another");
  expect((await arrive(changed, { Cookie: cookie })).to).toBe("/?sso=expired");
  // A provider can't use the answer of another one.
  const mixed = new URL(back.href.replace("/main/", "/other/"));
  expect((await arrive(mixed, { Cookie: cookie })).to).toBe("/?sso=expired");

  const good = await arrive(back, { Cookie: cookie });
  expect(await me(good.headers)).toBeDefined();
  expect(good.cookies.some((one) => one.startsWith("freshboot_sso=;"))).toBe(
    true,
  );
  // The same once more.
  const again = await arrive(back, { Cookie: cookie });
  expect(again).toMatchObject({ to: "/?sso=expired", headers: null });
  // The code of one sign in with the state of another.
  const fresh = await leave();
  fresh.back.searchParams.set("code", back.searchParams.get("code")!);
  const replayed = await arrive(fresh.back, { Cookie: fresh.cookie });
  expect(replayed).toMatchObject({ to: "/?sso=failed", headers: null });
  expect(JSON.stringify(why())).toContain("invalid_grant");
});

it.each([
  ["another nonce", { nonce: "changed" }, 0, "failed"],
  ["another audience", { aud: "somebody else" }, 0, "failed"],
  ["another issuer", { iss: "http://127.0.0.1:9" }, 0, "failed"],
  ["a clock that is wrong", {}, -3600, "clock"],
])("checks the token: %s", async (_, wrong, clock, reason) => {
  const { signIn, main, why } = await start();
  Object.assign(main.state, { wrong, clock });
  const answer = await signIn();
  expect(answer).toMatchObject({ to: `/?sso=${reason}`, headers: null });
  expect(why()).toMatchObject({ provider: "main", reason });
});

it("lets in only checked emails of the right domains", async () => {
  const { signIn, main } = await start({ emailDomains: ["Example.com"] });
  const come = async (person: object) => {
    main.state.person = { sub: JSON.stringify(person), ...person };
    return (await signIn()).to;
  };
  const checked = { email_verified: true };
  expect(await come({ email: "a@example.com", ...checked })).toBe("/");
  expect(await come({ email: "a@example.com" })).toBe("/?sso=domain");
  expect(await come({ email: "a@sub.example.com", ...checked })).toBe(
    "/?sso=domain",
  );
  expect(await come({ email: "a@evil.com", ...checked })).toBe("/?sso=domain");
  expect(await come({})).toBe("/?sso=domain");
});

it("gives the role of the groups at every sign in", async () => {
  const { signIn, me, main, root, server, save } = await start({
    roleGroups: { admin: ["Ops"], member: ["dev"] },
  });
  const roleWith = async (groups?: unknown) => {
    main.state.extra = groups === undefined ? {} : { groups };
    return (await me((await signIn()).headers)).role;
  };
  main.state.person = { sub: "1", preferred_username: "ada" };
  expect(await roleWith(["/dev", "other"])).toBe("member");
  expect(await roleWith(["dev", "/ops"])).toBe("admin");
  expect(await roleWith([])).toBe("viewer");
  expect(await roleWith()).toBe("viewer");
  // The last admin stays one.
  expect(await roleWith(["ops"])).toBe("admin");
  server.services.users.change(root.user.id, { role: "viewer" });
  expect(await roleWith(["dev"])).toBe("admin");
  // Without groups an admin here decides.
  server.services.users.change(root.user.id, { role: "admin" });
  await save({ roleGroups: {} });
  expect(await roleWith(["dev"])).toBe("admin");
});

it("does not let in who has no account, is disabled or came too late", async () => {
  const { signIn, me, main, save, root, ask, leave, arrive } = await start();
  const { id } = await me((await signIn()).headers);
  await save({ createAccounts: false });
  expect((await signIn()).to).toBe("/");
  main.state.person = { sub: "new" };
  expect((await signIn()).to).toBe("/?sso=no_account");
  main.state.person = { sub: "1" };
  const { headers } = root;
  await ask(`PATCH /users/${id}`, { headers, body: { disabled: true } });
  expect((await signIn()).to).toBe("/?sso=disabled");
  const late = await leave();
  await save({ enabled: false });
  expect((await arrive(late.back, { Cookie: late.cookie })).to).toBe(
    "/?sso=off",
  );
  expect((await ask("POST /auth/sso/main")).status).toBe(404);
  expect((await ask("GET /auth")).body.sso).toEqual([]);
});

it("links an account only while its owner is signed in", async () => {
  const { ask, server, arrive, main, me, signIn } = await start();
  const ada = await server.account("member", "ada");
  const begin = async (headers: Headers, body: object) =>
    ask("POST /me/sso/main", { headers, body });
  expect((await begin(ada.headers, {})).body.error.code).toBe(
    "password_needed",
  );
  main.state.person = { sub: "5" };
  const link = async (who: { headers: Headers }, as = who) => {
    const { body, cookie } = await begin(who.headers, { password: PASSWORD });
    const Cookie = `${as.headers.Cookie}; ${cookie}`;
    return (await arrive(await visit(body.address), { Cookie })).to;
  };
  const bob = await server.account("member", "bob");
  expect(await link(ada, bob)).toBe("/settings/password?sso=expired");
  expect(await link(ada)).toBe("/settings/password?sso=linked");
  expect((await me((await signIn()).headers)).id).toBe(ada.user.id);
  expect(await link(bob)).toBe("/settings/password?sso=linked_elsewhere");
  main.state.person = { sub: "6" };
  expect(await link(ada)).toBe("/settings/password?sso=already_linked");
  const { headers } = ada;
  expect((await ask("DELETE /me/sso/main", { headers })).status).toBe(204);
  expect((await ask("GET /me/sso", { headers })).body.items).toEqual([]);
});

it("asks for a second step only when an admin wants it", async () => {
  const { ask, root, signIn, main } = await start();
  main.state.person = { sub: "1" };
  const set = (body: object) =>
    ask("PATCH /settings", { headers: root.headers, body });
  await set({ "auth.codeRoles": ["viewer"] });
  expect((await signIn()).headers).not.toBeNull();
  await set({ "auth.codeAfterSso": true });
  const { headers, cookies } = await signIn();
  expect(headers).toBeNull();
  const Cookie = cookies
    .find((one) => one.startsWith("freshboot_sign_in="))!
    .split(";")[0]!;
  const state = await ask("GET /auth", { headers: { Cookie } });
  expect(state.body).toMatchObject({ me: null, waiting: "set_up" });
});

it("turns passwords off only after an admin came in without one", async () => {
  const { ask, root, signIn, main, me, server, save } = await start({
    roleGroups: { admin: ["ops"] },
  });
  const { headers } = root;
  const off = () =>
    ask("PATCH /settings", { headers, body: { "auth.passwords": false } });
  const password = () =>
    ask("POST /auth/sign-in", {
      body: { username: "root", password: PASSWORD },
    });
  expect((await off()).status).toBe(409);
  // Somebody who is no admin does not count.
  main.state.person = { sub: "1" };
  await signIn();
  expect((await off()).status).toBe(409);
  main.state.person = { sub: "2", groups: ["ops"] };
  const admin = await me((await signIn()).headers);
  expect((await off()).status).toBe(200);
  expect((await password()).status).toBe(403);
  expect((await ask("GET /auth")).body).toMatchObject({ passwords: false });

  // Nothing may take the last way in away.
  const refused = [
    save({ enabled: false }),
    ask("DELETE /sso/providers/main", { headers }),
    ask(`PATCH /users/${admin.id}`, { headers, body: { role: "member" } }),
    ask(`PATCH /users/${admin.id}`, { headers, body: { disabled: true } }),
    ask(`DELETE /users/${admin.id}`, { headers }),
    ask(`DELETE /users/${admin.id}/sso/main`, { headers }),
  ];
  for (const answer of refused) expect((await answer).status).toBe(409);
  main.state.person = { sub: "2", groups: [] };
  expect((await me((await signIn()).headers)).role).toBe("admin");

  // What the command on the server writes counts at once.
  server.services.db.$client.exec(
    `UPDATE settings SET value = 'true' WHERE name = 'auth.passwords'`,
  );
  expect((await password()).status).toBe(200);
});

it("keeps the secret to itself", async () => {
  const { ask, root, main, save, server } = await start();
  const { headers } = root;
  const { clientSecret } = main.settings;
  const list = await ask("GET /sso/providers", { headers });
  expect(list.body.items).toMatchObject([
    {
      hasSecret: true,
      redirectAddress: `${server.url}/api/v1/auth/sso/main/callback`,
    },
  ]);
  const { db } = server.services;
  const rows = db.$client.prepare("SELECT * FROM sso_providers").all();
  const log = await ask("GET /audit", { headers });
  for (const seen of [list.body, rows, log.body]) {
    expect(JSON.stringify(seen)).not.toContain(clientSecret);
  }
  // It is not sent to a new address.
  const moved = { clientSecret: undefined, issuer: "http://127.0.0.1:9" };
  expect((await save(moved)).status).toBe(400);
  expect((await save({ clientSecret: undefined })).body.hasSecret).toBe(true);
  expect((await save({ clientSecret: null })).body.hasSecret).toBe(false);
});

it("keeps the address of a provider that accounts use", async () => {
  const { signIn, save } = await start();
  await signIn();
  const other = await testProvider();
  expect((await save({}, other)).status).toBe(409);
});

it("finds the usual mistakes before somebody signs in", async () => {
  const { ask, root, main } = await start();
  const test = async (more: object = {}) => {
    const { body } = await ask("POST /sso/providers/main/test", {
      headers: root.headers,
      body: { ...main.settings, ...more },
    });
    return Object.fromEntries(
      body.checks.map((one: Record<string, string>) => [
        one.check,
        `${one.result}: ${one.message}`,
      ]),
    );
  };
  const good = await test();
  expect(good.address).toMatch(/^ok/);
  expect(good.keys).toMatch(/^ok/);
  expect(good.clock).toMatch(/^ok/);
  expect(good.client).toMatch(/^ok/);
  // Nobody signed in, so nobody knows.
  expect(good.redirect).toMatch(/^unknown/);
  expect((await test({ clientSecret: "wrong" })).client).toMatch(/^failed/);
  const lost = { clientSecret: "x", issuer: `${main.base}/nowhere` };
  expect((await test(lost)).address).toMatch(/^failed: .* 404$/);
  main.state.issuer = "https://login.example.com";
  expect((await test()).address).toContain(
    "calls itself https://login.example.com",
  );
  const cloud = { clientSecret: "x", issuer: "http://169.254.169.254/latest" };
  expect((await test(cloud)).address).toContain("never fetched");
});

it("reads names and groups however a provider writes them", () => {
  expect(usernameOf([{ email: "zoë.m@example.com" }])).toBe("zoe.m");
  expect(usernameOf([{ preferred_username: "../../etc" }])).toBe("etc");
  expect(usernameOf([{ name: "日本" }])).toBe("user");
  expect(usernameOf([{ name: { a: 1 } }])).toBe("user");
  const groups = (claims: object, claim = "groups") =>
    [...groupsOf([claims as Record<string, unknown>], claim)].sort();
  expect(groups({ groups: ["/A", "b", 3] })).toEqual(["a", "b"]);
  expect(groups({ groups: "A, b" })).toEqual(["a", "b"]);
  expect(groups({ groups: { a: {}, b: {} } })).toEqual(["a", "b"]);
  expect(groups({ realm: { roles: ["x"] } }, "realm.roles")).toEqual(["x"]);
  expect(groups({}, "__proto__.x")).toEqual([]);
  const rules = {
    roleGroups: { admin: ["a"], member: [], viewer: ["v"] },
    groupsClaim: "groups",
    defaultRole: "member" as const,
  };
  expect(roleOf(rules, [{ groups: ["v", "a"] }])).toBe("admin");
  expect(roleOf(rules, [{ groups: ["v"] }])).toBe("viewer");
  expect(roleOf(rules, [{}])).toBe("member");
});
