import { expect, it } from "vitest";
import type { Machine, Test } from "../../../types/tests.ts";
import { Problem } from "../../http/errors.ts";
import { person, playHost } from "../lib/machines.ts";
import { testServer } from "../lib/server.ts";

const small = { hello: { memoryMb: 5200 } };

/** Where each machine is: its state, or why it waits and its place. */
const places = ({ machines }: Test) =>
  machines.map(({ state }) =>
    state.state === "queued" ? `${state.reason} ${state.place}` : state.state,
  );

async function start(options: Parameters<typeof playHost>[0] = {}) {
  const server = await testServer();
  const host = playHost(options);
  await host.connect(server);
  const me = person(server);
  const show = async (test: Test) =>
    places(await me.must(`GET /tests/${test.id}`));
  return { server, host, me, show };
}

const idsOf = ({ machines }: Test) => machines.map(({ id }) => id);
const opened = (host: ReturnType<typeof playHost>) =>
  host
    .sent("machine.open")
    .map(({ params }) => (params as { machine: string }).machine);

it("opens waiting machines in order when room frees up", async () => {
  const { host, me, show } = await start(small);
  const first = await me.open(4);
  await expect
    .poll(() => show(first))
    .toEqual(["ready", "ready", "no_room 1", "no_room 2"]);
  const second = await me.open(1);
  await expect.poll(() => show(second)).toEqual(["no_room 3"]);
  expect((await me.must(`GET /tests/${second.id}`)).state).toBe("queued");

  const [a = "", b = "", c = "", d = ""] = idsOf(first);
  await me.must(`POST /machines/${b}/close`);
  await expect
    .poll(() => show(first))
    .toEqual(["ready", "closed", "ready", "no_room 1"]);
  await expect.poll(() => show(second)).toEqual(["no_room 2"]);
  await me.must(`POST /machines/${a}/close`);
  await me.must(`POST /machines/${c}/close`);
  await expect.poll(() => show(second)).toEqual(["ready"]);
  expect(opened(host)).toEqual([a, b, c, d, ...idsOf(second)]);

  const waited = (await me.timeline(second.id))[0];
  expect(waited).toMatchObject({
    state: { state: "queued", reason: "no_room" },
  });
  expect(waited?.endedAt).not.toBeNull();
});

it("does not let a small machine pass a large one", async () => {
  const { me, show } = await start({ hello: { memoryMb: 12_000 } });
  const first = await me.open(2);
  await expect.poll(() => show(first)).toEqual(["ready", "ready"]);
  const large = await me.open(1, {
    systems: [
      { system: "debian-13", size: { cpus: 4, memoryMb: 8192 } },
      { system: "debian-13" },
    ],
  });
  await expect.poll(() => show(large)).toEqual(["no_room 1", "no_room 2"]);
  await me.must(`POST /tests/${first.id}/close`);
  await expect.poll(() => show(large)).toEqual(["ready", "ready"]);
});

it("lets others pass a machine that fits nowhere", async () => {
  const { me, show } = await start(small);
  const test = await me.open(1, {
    systems: [
      { system: "debian-13", size: { cpus: 4, memoryMb: 8192 } },
      { system: "debian-13" },
    ],
  });
  await expect.poll(() => show(test)).toEqual(["no_room 1", "ready"]);
  await me.must(`POST /machines/${idsOf(test)[0]}/close`);
  await expect.poll(() => show(test)).toEqual(["closed", "ready"]);
});

it("keeps the limits per person and in total", async () => {
  const server = await testServer({ dev: false });
  const host = playHost();
  await host.connect(server);
  const admin = person(server, (await server.account("admin")).headers);
  const ada = person(server, (await server.account("member", "ada")).headers);
  const bob = person(server, (await server.account("member", "bob")).headers);
  await admin.must("PATCH /settings", {
    "machines.perPerson": 1,
    "machines.total": 2,
  });
  const show = async (test: Test) =>
    places(await admin.must(`GET /tests/${test.id}`));
  const hers = await ada.open(2);
  await expect.poll(() => show(hers)).toEqual(["ready", "person_limit 1"]);
  const his = await bob.open(2);
  await expect.poll(() => show(his)).toEqual(["ready", "total_limit 2"]);
  await admin.must("PATCH /settings", {
    "machines.perPerson": 2,
    "machines.total": 4,
  });
  await expect.poll(() => show(his)).toEqual(["ready", "ready"]);
  await expect.poll(() => show(hers)).toEqual(["ready", "ready"]);
});

it("picks the host with the fewest machines", async () => {
  const { server, host, me } = await start();
  const { host: added, token } = server.services.hosts.create("Second");
  const second = playHost({ token });
  await second.connect(server);
  const test = await me.open(4);
  await expect.poll(() => host.machines.size).toBe(2);
  await expect.poll(() => second.machines.size).toBe(2);

  await me.must(`PATCH /hosts/${added.id}`, { enabled: false });
  await me.must("PATCH /hosts/builtin", { maxMachines: 3 });
  const more = await me.open(2);
  await expect.poll(() => host.machines.size).toBe(3);
  const { machines } = await me.must(`GET /tests/${more.id}`);
  expect(places({ machines } as Test)).toEqual(["ready", "no_room 1"]);
  expect(second.machines.size).toBe(2);
  await me.must(`POST /tests/${test.id}/close`);
  await expect.poll(() => second.machines.size).toBe(0);
  await expect.poll(() => host.machines.size).toBe(2);
});

it("waits when the host says that it is full", async () => {
  const full = new Problem("no_room", "Full");
  const { host, me, show } = await start({
    answers: { "machine.open": () => full },
  });
  const test = await me.open();
  await expect.poll(() => show(test)).toEqual(["no_room 1"]);
  expect(host.sent("machine.open").length).toBe(1);
  await me.must(`POST /tests/${test.id}/close`);
  expect(await show(test)).toEqual(["closed"]);
});

it("waits for a host that is not there", async () => {
  const { host, me, show } = await start();
  host.drop();
  await expect
    .poll(async () => (await me.must("GET /systems")).items[0].available)
    .toBe(false);
  const test = await me.open();
  expect(await show(test)).toEqual(["no_host 1"]);
  const [machine] = (await me.must(`GET /tests/${test.id}`))
    .machines as Machine[];
  expect(machine).toMatchObject({ host: null, lost: false });
  await host.connect(me.server);
  await expect.poll(() => show(test)).toEqual(["ready"]);
});

it("fails when the host can't open it", async () => {
  const { me, show } = await start({
    answers: {
      "machine.open": () => new Problem("not_ready", "It is not built"),
    },
  });
  const test = await me.open();
  await expect.poll(() => show(test)).toEqual(["closed"]);
  const [machine] = (await me.must(`GET /tests/${test.id}`))
    .machines as Machine[];
  expect(machine?.failure).toEqual({
    step: "starting",
    code: "not_ready",
    message: "It is not built",
  });
});
