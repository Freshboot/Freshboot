import { expect, it } from "vitest";
import { debian, person, playHost } from "../lib/machines.ts";
import { testServer } from "../lib/server.ts";

const windows = {
  ...debian,
  id: "windows-11",
  name: "Windows 11",
  family: "windows",
} as const;

async function start() {
  const server = await testServer({ dev: false });
  await playHost({ systems: [debian, windows] }).connect(server);
  const admin = person(server, (await server.account("admin")).headers);
  const member = person(server, (await server.account("member")).headers);
  const settings = (changes: object) => admin.must("PATCH /settings", changes);
  const open = (who: typeof admin, system: object, more = {}) =>
    who.ask("POST /tests", { name: "x", systems: [system], ...more });
  return { server, admin, member, settings, open };
}

it("limits what members open, not what admins open", async () => {
  const { admin, member, settings, open } = await start();
  const win = { system: "windows-11" };
  const big = { system: "debian-13", size: { cpus: 4, memoryMb: 8192 } };
  expect((await open(member, win)).status).toBe(200);
  await settings({ "members.windows": false, "members.maxMemoryMb": 4096 });
  expect(await open(member, win)).toMatchObject({
    status: 403,
    body: { error: { code: "forbidden" } },
  });
  expect((await open(member, big)).status).toBe(403);
  expect((await open(member, { system: "debian-13" })).status).toBe(200);
  expect((await open(admin, win)).status).toBe(200);
  expect((await open(admin, big)).status).toBe(200);
  expect((await member.must("GET /auth")).me.limits).toMatchObject({
    windows: false,
    maxMemoryMb: 4096,
  });
  expect((await admin.must("GET /auth")).me.limits).toMatchObject({
    windows: true,
    maxMemoryMb: null,
  });
});

it("does not go around the limits by adding, or running again", async () => {
  const { member, settings, open } = await start();
  const test = (await open(member, { system: "windows-11" })).body;
  await settings({ "members.windows": false });
  const add = await member.ask(`POST /tests/${test.id}/machines`, {
    system: "windows-11",
  });
  expect(add.status).toBe(403);
  expect((await member.ask(`POST /tests/${test.id}/run-again`)).status).toBe(
    403,
  );
});

it("limits how many and how long", async () => {
  const { admin, member, settings, open } = await start();
  await settings({ "members.perPerson": 1, "members.maxMinutes": 30 });
  const first = (await open(member, { system: "debian-13" })).body;
  const id = first.machines[0].id;
  await expect.poll(() => member.state(id)).toBe("ready");
  const second = (await open(member, { system: "debian-13" })).body;
  expect(await member.state(second.machines[0].id)).toBe("queued");
  const { createdAt, closesAt } = await member.machine(id);
  const lasts = Date.parse(closesAt ?? "") - Date.parse(createdAt);
  expect(Math.round(lasts / 60_000)).toBe(30);
  const extend = async (who: typeof admin, minutes: number) =>
    (await who.ask(`POST /machines/${id}/extend`, { seconds: minutes * 60 }))
      .status;
  expect(await extend(member, 31)).toBe(400);
  expect(await extend(member, 29)).toBe(200);
  expect(await extend(admin, 31)).toBe(200);

  const big = await admin.open(2);
  for (const machine of big.machines) {
    await expect.poll(() => admin.state(machine.id)).toBe("ready");
  }
});

it("lets only admins add apps from links when that is wanted", async () => {
  const { admin, member, settings } = await start();
  await settings({ "members.links": false });
  const add = (who: typeof admin) =>
    who.ask("POST /builds", { link: "http://127.0.0.1:1/x.deb" });
  expect(await add(member)).toMatchObject({
    status: 403,
    body: { error: { message: expect.stringContaining("admins") } },
  });
  // It gets as far as the address, which is a private one.
  expect(JSON.stringify((await add(admin)).body)).not.toContain("admins can");
});
