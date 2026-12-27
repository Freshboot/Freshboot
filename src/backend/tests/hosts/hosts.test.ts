import { expect, it } from "vitest";
import type { System } from "../../../types/systems.ts";
import { debian, person, playHost } from "../lib/machines.ts";
import { refusal, testServer } from "../lib/server.ts";

const windows: System = {
  ...debian,
  id: "windows-11",
  name: "Windows 11",
  family: "windows",
  licenses: ["windows"],
};

async function twoHosts() {
  const server = await testServer();
  const first = playHost({
    systems: [debian, { ...windows, state: "not_built" }],
    answers: {
      "systems.build": () => ({}),
      "systems.cancel": () => ({}),
      "systems.delete": () => ({}),
      "systems.log": ({ system, from }: { system: string; from: number }) => ({
        from,
        next: from + 7,
        text: system,
      }),
    },
  });
  await first.connect(server);
  const { host, token } = server.services.hosts.create("Second");
  const second = playHost({ systems: [windows], token });
  await second.connect(server);
  return { server, first, second, id: host.id, token, me: person(server) };
}

it("merges the systems of all hosts", async () => {
  const { me, second, id } = await twoHosts();
  const show = async () => {
    const { items } = await me.must("GET /systems");
    return items.map(
      (system: {
        id: string;
        available: boolean;
        hosts: { id: string; state: string; connected: boolean }[];
      }) => [
        system.id,
        system.available,
        ...system.hosts.map(({ state, connected }) => `${state} ${connected}`),
      ],
    );
  };
  expect(await show()).toEqual([
    ["debian-13", true, "ready true"],
    ["windows-11", true, "not_built true", "ready true"],
  ]);
  second.drop();
  await expect.poll(show).toEqual([
    ["debian-13", true, "ready true"],
    ["windows-11", false, "not_built true", "ready false"],
  ]);
  expect((await me.must("GET /systems/windows-11")).hosts[1].id).toBe(id);
  expect((await me.ask("GET /systems/beos")).status).toBe(404);
});

it("builds, cancels and deletes a system", async () => {
  const { server, first, me } = await twoHosts();
  const seen: unknown[] = [];
  server.services.events.subscribe(({ event, data }) => {
    if (event === "system.changed") seen.push(data);
  });
  const url = "/hosts/builtin/systems/windows-11";
  await me.must(`POST ${url}/build`, { accepted: ["windows"] });
  expect(first.sent("systems.build")[0]?.params).toMatchObject({
    system: "windows-11",
    accepted: [{ license: "windows", by: "dev" }],
  });
  const build = {
    step: "download",
    number: 1,
    steps: 4,
    message: "Downloading",
    startedAt: new Date().toISOString(),
  };
  first.event("systems.changed", {
    system: { ...windows, state: "building", build },
  });
  await expect
    .poll(() => seen.at(-1))
    .toMatchObject({ id: "windows-11", hosts: [{ build }, {}] });
  await me.must(`POST ${url}/cancel`);
  await me.must(`DELETE ${url}`);
  expect((await me.ask(`DELETE ${url.replace("11", "95")}`)).status).toBe(404);
  const { items } = await me.must("GET /audit?limit=3");
  expect(items.map(({ action }: { action: string }) => action)).toEqual([
    "system.deleted",
    "system.build_cancelled",
    "system.build_started",
  ]);
});

it("builds Windows from an own file", async () => {
  const { first, me, server } = await twoHosts();
  const windows = "/hosts/builtin/systems/windows-11/build";
  const accepted = ["windows"];
  const uploaded = await fetch(`${server.url}/api/v1/uploads?name=Win11.iso`, {
    method: "POST",
    headers: { "Content-Type": "application/octet-stream" },
    body: "not really",
  });
  const { id } = (await uploaded.json()) as { id: string };
  const key = "AAAAA-BBBBB-CCCCC-DDDDD-EEEEE";
  await me.must(`POST ${windows}`, {
    accepted,
    source: { kind: "file", upload: id, key },
  });
  await me.must(`POST ${windows}`, {
    accepted,
    source: { kind: "file", name: "mine.iso" },
  });
  const sent = first
    .sent("systems.build")
    .map(
      ({ params }) =>
        (params as { source: { file?: { path: string } } }).source,
    );
  expect(sent).toEqual([
    {
      kind: "file",
      key,
      file: expect.objectContaining({ name: "Win11.iso", size: 10 }) as unknown,
    },
    { kind: "file", name: "mine.iso" },
  ]);
  const { items } = await me.must("GET /audit?limit=2");
  expect(items[0].details).toMatchObject({ source: "file" });
  expect(JSON.stringify(items)).not.toContain(key);

  for (const source of [
    { kind: "file" },
    { kind: "file", name: "../secret" },
    { kind: "file", name: "a.iso", upload: id },
    { kind: "file", name: "a.iso", key: "guess" },
    { kind: "evaluation", key },
    { kind: "publisher", name: "a.iso" },
    { kind: "elsewhere" },
  ]) {
    const { status } = await me.ask(`POST ${windows}`, { accepted, source });
    expect(status, JSON.stringify(source)).toBe(400);
  }
  const evaluation = { source: { kind: "evaluation" } };
  const others = [
    [windows, { ...evaluation, refresh: true }],
    ["/hosts/builtin/systems/debian-13/build", evaluation],
  ] as const;
  for (const [url, body] of others) {
    expect((await me.ask(`POST ${url}`, body)).status).toBe(400);
  }
  expect(first.sent("systems.build")).toHaveLength(2);
});

it("updates a system and shows the log of a build", async () => {
  const { first, me } = await twoHosts();
  const url = "/hosts/builtin/systems/debian-13";
  await me.must(`POST ${url}/build`, { refresh: true });
  expect(first.sent("systems.build")[0]?.params).toEqual({
    system: "debian-13",
    accepted: [],
    refresh: true,
  });
  const { items } = await me.must("GET /audit?limit=1");
  expect(items[0].action).toBe("system.update_started");

  expect(await me.must(`GET ${url}/log?from=5`)).toEqual({
    from: 5,
    next: 12,
    text: "debian-13",
  });
  expect((await me.ask(`GET ${url}/log?from=-1`)).status).toBe(400);
  expect((await me.ask("GET /hosts/builtin/systems/beos/log")).status).toBe(
    404,
  );
});

it("removes a host once it has no open machines", async () => {
  const { server, second, me, id, token } = await twoHosts();
  const test = await me.open(1, { systems: [{ system: "windows-11" }] });
  const machine = test.machines[0]?.id ?? "";
  await expect.poll(() => me.state(machine)).toBe("ready");
  expect((await me.ask(`DELETE /hosts/${id}`)).status).toBe(409);
  expect((await me.ask("DELETE /hosts/builtin")).status).toBe(409);

  second.drop();
  await expect.poll(() => me.state(machine)).toBe("lost ready");
  await me.must(`DELETE /hosts/${id}`);
  expect(await me.machine(machine)).toMatchObject({
    host: null,
    state: { state: "closed" },
    failure: { code: "missing" },
  });
  const Authorization = `Bearer ${token}`;
  expect(await refusal(`${server.ws}/host/v1/control`, { Authorization })).toBe(
    401,
  );
  expect((await me.must("GET /hosts")).items).toHaveLength(1);
});

it("cuts off a host that is removed", async () => {
  const { server, me, id } = await twoHosts();
  const host = server.services.hosts.get(id);
  await me.must(`DELETE /hosts/${id}`);
  expect(host.connected).toBe(false);
  expect((await me.must("GET /systems")).items[1].available).toBe(false);
});

it("remembers hosts over a restart", async () => {
  const { server, id } = await twoHosts();
  await person(server).must(`PATCH /hosts/${id}`, { enabled: false });
  await server.close();
  const again = person(await testServer({ dataDir: server.dataDir }));
  expect(await again.must(`GET /hosts/${id}`)).toMatchObject({
    name: "Second",
    state: "lost",
    enabled: false,
    facts: { hostname: "server-1" },
    systems: [{ id: "windows-11" }],
  });
});
