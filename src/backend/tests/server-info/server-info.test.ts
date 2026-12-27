import { expect, it, vi } from "vitest";
import { log } from "../../log.ts";
import { scrubber } from "../../server-info/scrub.ts";
import { person, playHost } from "../lib/machines.ts";
import { testServer } from "../lib/server.ts";

it("says what takes the disk", async () => {
  const { ask, account } = await testServer({ dev: false });
  const { headers } = await account("admin");
  const { body } = await ask("GET /server", { headers });
  expect(body.disk.totalBytes).toBeGreaterThan(body.disk.freeBytes);
  const uses = Object.fromEntries(
    body.uses.map((one: { kind: string; bytes: number }) => [
      one.kind,
      one.bytes,
    ]),
  );
  expect(uses.database).toBeGreaterThan(1000);
  expect(uses).toMatchObject({ apps: 0, results: 0, uploads: 0, systems: 0 });
});

/** Everything here is made up, and none of it may be in the file. */
const planted = {
  session: "q3J8vYxkP0sLm2Nn7RtUw5ZaBcDeFgHiJkLmNoPqRsT",
  key: "fbk_Zx9QwErTyUiOpAsDfGhJkLzXcVbNm0123456789abcd",
  github: "ghp_16C7e42F292c6912E7710c838347Ae178B4a",
  jwt: "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N",
  password: "hunter2!",
  short: "s3cret",
  user: "wilhelmina",
  email: "wilhelmina@corp.example",
  stranger: "stranger@mail.example",
  app: "Project Bluebird",
  test: "Bluebird before the launch",
  host: "Cellar Server",
  hostname: "nas-in-the-cellar",
  publicHost: "freshboot.corp.example",
  git: "git.internal.example",
  ipv4: "192.168.44.17",
  ipv6: "fd12:3456:789a::17",
  mac: "52:54:00:ab:cd:ef",
  home: "/home/wjansen/data",
};

it("leaves out secrets, names and addresses", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const server = await testServer({ dev: false });
  const { account, services, url } = server;
  const { headers } = await account("admin", planted.user);
  const { settings, users, vault, sso, hosts } = services;
  users.change(users.findByName(planted.user)!.id, { email: planted.email });
  settings.change({
    "server.publicUrl": `https://${planted.publicHost}`,
    "links.allow": [planted.ipv4],
  });
  sso.save(
    "corp",
    {
      name: "Corp Login",
      issuer: `https://${planted.git}`,
      clientId: "a-client",
      clientSecret: planted.password,
      scopes: "openid",
      enabled: true,
      createAccounts: false,
      defaultRole: "viewer",
      emailDomains: ["corp.example"],
      groupsClaim: "groups",
      roleGroups: { admin: [], member: [], viewer: [] },
    },
    url,
  );
  const host = playHost({
    hello: {
      hostname: planted.hostname,
      checks: [
        {
          id: "network",
          status: "warning",
          message: `${planted.hostname} has ${planted.ipv4} and ${planted.ipv6} at ${planted.mac}`,
        },
      ],
    },
  });
  await host.connect(server);
  hosts.change("builtin", { name: planted.host });
  const admin = person(server, headers);
  await admin.must("POST /tests", {
    name: planted.test,
    systems: [{ system: "debian-13" }],
  });
  const { db } = services;
  db.$client.exec(
    `INSERT INTO apps (id, name, private, key, created_at) VALUES ('a_1', '${planted.app}', 0, 'x', '2026-01-01')`,
  );

  log.error("a request failed", {
    error: new Error(
      `GET https://${planted.user}:${planted.password}@${planted.git}/x?token=${planted.short} failed`,
    ),
    headers: {
      authorization: `Bearer ${planted.key}`,
      cookie: `freshboot_session=${planted.session}`,
    },
  });
  log.warn(`password=${planted.password} for ${planted.stranger}`);
  log.warn(`client_secret: "${planted.short}"`, { sent: planted.jwt });
  log.warn(`${planted.github} is wrong, says ${planted.git}`);
  log.warn(`could not test ${planted.app} on ${planted.host.toUpperCase()}`);
  log.warn(`no file ${planted.home}/x.db`, { from: planted.ipv4 });

  const answer = await fetch(`${url}/api/v1/server/diagnostics`, { headers });
  expect(answer.headers.get("Content-Disposition")).toContain("attachment");
  const text = await answer.text();
  for (const [what, secret] of Object.entries(planted)) {
    expect(text.toLowerCase(), what).not.toContain(secret.toLowerCase());
  }
  for (const part of ["wjansen", "bluebird", "cellar", "corp", "a-client"]) {
    expect(text.toLowerCase()).not.toContain(part);
  }
  const { hostToken } = services;
  expect(text).not.toContain(hostToken);
  expect(text).not.toContain(vault.seal("x", "y").slice(0, 3));

  // And it is still of use.
  const file = JSON.parse(text);
  expect(file.hosts[0]).toMatchObject({
    host: 1,
    state: "connected",
    systems: [{ id: "debian-13", state: "ready" }],
  });
  expect(file.hosts[0].facts.checks[0].message).toMatch(/^\[name\] has/);
  expect(file.settings).toMatchObject({
    "server.publicUrl": "set",
    "links.allow": { entries: 1 },
    "machines.perPerson": 10,
  });
  expect(
    file.problems.some((one: { text: string }) =>
      one.text.startsWith("a request failed"),
    ),
  ).toBe(true);
  expect(file.counts).toMatchObject({ accounts: 1, apps: 1, tests: 1 });
});

it("leaves what helps to find a bug", () => {
  const scrub = scrubber(["ada", "a"]);
  for (const text of [
    "at processTicksAndRejections (node:internal/process/task_queues:104:5)",
    "at Tests.create (src/backend/machines/tests.ts:120:13)",
    "installer_failed: exit code 1603 after 12 s",
    "version 0.1.0 on 2026-12-27",
  ]) {
    expect(scrub(text)).toBe(text);
  }
  expect(scrub("at A.b (file:///home/x/fb/src/backend/a.ts:1:2)")).toBe(
    "at A.b (src/backend/a.ts:1:2)",
  );
  expect(scrub("nas.example (src down)")).toBe("[address] (src down)");
  expect(scrub("Ada and adam")).toBe("[name] and adam");
});
