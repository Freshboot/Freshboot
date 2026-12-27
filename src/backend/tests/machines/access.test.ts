import { expect, it } from "vitest";
import type { Test } from "../../../types/tests.ts";
import { person, playHost } from "../lib/machines.ts";
import { testServer } from "../lib/server.ts";

async function start() {
  const server = await testServer({ dev: false });
  const host = playHost();
  await host.connect(server);
  const accounts = {
    ada: await server.account("member", "ada"),
    bob: await server.account("member", "bob"),
    vera: await server.account("viewer", "vera"),
    root: await server.account("admin", "root"),
  };
  const [ada, bob, vera, root] = [
    accounts.ada,
    accounts.bob,
    accounts.vera,
    accounts.root,
  ].map(({ headers }) => person(server, headers));
  if (!ada || !bob || !vera || !root) throw new Error("nobody");
  return { server, host, accounts, ada, bob, vera, root };
}

/** Everything that changes a test or its machine. */
const changes = (test: string, machine: string) => [
  ["PATCH", `/tests/${test}`, { name: "Mine" }],
  ["POST", `/tests/${test}/close`],
  ["POST", `/tests/${test}/machines`, { system: "debian-13" }],
  ["DELETE", `/tests/${test}`],
  ["POST", `/machines/${machine}/wipe`],
  ["POST", `/machines/${machine}/close`],
  ["POST", `/machines/${machine}/extend`, {}],
  ["PUT", `/machines/${machine}/network`, { mode: "off" }],
  ["POST", `/machines/${machine}/install`, { file: "f_1" }],
  ["POST", `/machines/${machine}/files`, { file: "f_1" }],
  ["GET", `/machines/${machine}/files?path=/`],
  ["GET", `/machines/${machine}/files/content?path=/a`],
  [
    "POST",
    `/machines/${machine}/launch`,
    { target: { kind: "path", path: "/a" } },
  ],
  ["POST", `/machines/${machine}/command`, { command: "x" }],
  ["POST", `/machines/${machine}/screenshot`],
  ["POST", `/machines/${machine}/logs`, {}],
  [
    "POST",
    `/machines/${machine}/input`,
    { events: [{ type: "text", text: "x" }] },
  ],
  ["GET", `/machines/${machine}/clipboard`],
  ["PUT", `/machines/${machine}/clipboard`, { text: "x" }],
  ["GET", `/machines/${machine}/phone`],
  ["PATCH", `/machines/${machine}/phone`, { dark: true }],
];
const looks = (test: string, machine: string, operation: string) => [
  `GET /tests/${test}`,
  `GET /tests/${test}/timeline`,
  `GET /tests/${test}/artifacts`,
  `GET /machines/${machine}`,
  `GET /operations/${operation}`,
];

it("lets others look at a test but not touch it", async () => {
  const { ada, bob, vera, host } = await start();
  const test = await ada.open();
  const id = test.machines[0]?.id ?? "";
  await expect.poll(() => ada.state(id)).toBe("ready");
  const { id: operation } = await ada.must(`POST /machines/${id}/command`, {
    command: "x",
  });
  for (const route of looks(test.id, id, operation)) {
    expect((await vera.ask(route)).status, route).toBe(200);
  }
  const before = host.sent("machine.exec").length;
  for (const [method, path, body] of changes(test.id, id)) {
    const answer = await bob.ask(`${method} ${path}`, body);
    expect(answer.status, `${method} ${path}`).toBe(403);
  }
  expect(host.sent("machine.exec").length).toBe(before);
  expect(host.sent("machine.close")).toEqual([]);
});

it("hides a private test from everyone but its owner and admins", async () => {
  const { ada, bob, root } = await start();
  const test = await ada.open(1, { private: true });
  const id = test.machines[0]?.id ?? "";
  await expect.poll(() => ada.state(id)).toBe("ready");
  const { result, ...operation } = await ada.must(
    `POST /machines/${id}/screenshot`,
  );
  const all = [
    ...looks(test.id, id, operation.id),
    `GET /artifacts/${result.id}`,
    `POST /tests/${test.id}/run-again`,
    ...changes(test.id, id).map(([method, path]) => `${method} ${path}`),
  ];
  const bodies = new Map(
    changes(test.id, id).map(([method, path, body]) => [
      `${method} ${path}`,
      body,
    ]),
  );
  for (const route of all) {
    const answer = await bob.ask(route, bodies.get(route));
    expect(answer.status, route).toBe(404);
  }
  const listed = async (who: typeof bob) =>
    (await who.must("GET /tests")).items.map((one: Test) => one.id);
  expect(await listed(bob)).toEqual([]);
  expect(await listed(ada)).toEqual([test.id]);
  expect(await listed(root)).toEqual([test.id]);
});

it("sends news only to those who may see the test", async () => {
  const { server, accounts, ada } = await start();
  const { events } = server.services;
  const seen: string[] = [];
  const { ada: owner, bob } = accounts;
  const callerOf = ({ user }: typeof bob) =>
    ({
      kind: "user",
      id: user.id,
      name: user.username,
      role: user.role,
      via: { type: "dev" },
    }) as const;
  events.subscribe(({ event, audience }) => {
    if (/^(host|system|user|settings)/.test(event)) return;
    const who = [owner, bob]
      .filter((one) => audience(callerOf(one)))
      .map(({ user }) => user.username);
    seen.push(`${event} ${who.join(" ")}`);
  });
  const test = await ada.open(1, { private: true });
  const id = test.machines[0]?.id ?? "";
  await expect.poll(() => ada.state(id)).toBe("ready");
  await ada.must(`POST /machines/${id}/screenshot`);
  expect(new Set(seen)).toEqual(
    new Set([
      "test.changed ada",
      "machine.changed ada",
      "timeline.changed ada",
      "operation.changed ada",
      "artifact.added ada",
    ]),
  );
  await ada.must(`PATCH /tests/${test.id}`, { private: false });
  expect(seen.at(-1)).toBe("machine.changed ada bob");
  seen.length = 0;
  await ada.must(`PATCH /tests/${test.id}`, { private: true });
  expect(seen).toEqual([
    "test.deleted bob",
    "test.changed ada",
    "machine.changed ada",
  ]);
});

it("keeps the tests of an account that is gone", async () => {
  const { server, accounts, ada, root } = await start();
  const test = await ada.open();
  server.services.users.remove(accounts.ada.user.id);
  expect(await root.must(`GET /tests/${test.id}`)).toMatchObject({
    owner: null,
  });
});

it("writes down who did what", async () => {
  const { ada, root } = await start();
  const test = await ada.open();
  const id = test.machines[0]?.id ?? "";
  await expect.poll(() => ada.state(id)).toBe("ready");
  await ada.must(`PUT /machines/${id}/network`, { mode: "off" });
  await ada.must(`POST /machines/${id}/wipe`);
  await root.must(`POST /machines/${id}/close`);
  await root.must("PATCH /hosts/builtin", { name: "Big one" });
  const { items } = await root.must("GET /audit");
  expect(
    items.map((entry: { username: string; action: string }) =>
      [entry.username, entry.action].join(" "),
    ),
  ).toEqual([
    "root host.changed",
    "root machine.closed",
    "ada machine.wiped",
    "ada machine.network_changed",
    "ada test.created",
  ]);
});
