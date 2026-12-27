import { expect, it } from "vitest";
import type { NetworkPolicy } from "../../../types/network.ts";
import { readGateways } from "../../machines/network.ts";
import { person, playHost } from "../lib/machines.ts";
import { PASSWORD, testServer } from "../lib/server.ts";

it("blocks the addresses of the server and tells open machines", async () => {
  const server = await testServer();
  const host = playHost();
  await host.connect(server);
  const me = person(server);
  const test = await me.open(1, {
    network: { conditions: { delayMs: 100 } },
  });
  const id = test.machines[0]?.id ?? "";
  await expect.poll(() => me.state(id)).toBe("ready");
  const opened = host.sent("machine.open")[0]?.params as {
    network: NetworkPolicy;
  };
  expect(opened.network.conditions).toEqual({ delayMs: 100 });
  expect(host.sent("machine.network")).toEqual([]);

  const allow = [{ address: "10.1.0.0/16", ports: [443] }];
  await me.must("PATCH /settings", {
    "server.publicUrl": "http://192.0.2.7:8400",
    "network.allow": allow,
    "network.block": ["198.51.100.9"],
  });
  const last = () =>
    (
      host.sent("machine.network").at(-1)?.params as
        { policy: NetworkPolicy } | undefined
    )?.policy;
  await expect.poll(last).toMatchObject({
    mode: "internet",
    allow,
    block: expect.arrayContaining([
      ...opened.network.block,
      "192.0.2.7",
      "198.51.100.9",
    ]),
    conditions: { delayMs: 100 },
  });

  expect(
    await me.must(`PUT /machines/${id}/network`, { mode: "off" }),
  ).toMatchObject({
    network: { mode: "off", conditions: { delayMs: 100 } },
  });
  expect(last()?.mode).toBe("off");
});

it.each([
  "127.0.0.1",
  "0.0.0.0/8",
  "169.254.169.254",
  "224.0.0.1",
  "255.255.255.255",
  "168.63.129.16",
  "10.213.77.1",
  "::1",
  "fe80::1",
  "::ffff:10.0.0.1",
  "::ffff:7f00:1",
  "64:ff9b::a00:1",
  "2001:db8::1",
  "10.0.0.0/33",
  "10.0.0.0/08",
  "10.0.0.0/",
  "example.com",
  "",
])("refuses to allow %s", async (address) => {
  const me = person(await testServer());
  const answer = await me.ask("PATCH /settings", {
    "network.allow": [{ address, ports: [] }],
  });
  expect(answer.status).toBe(400);
  expect((await me.must("GET /settings"))["network.allow"]).toEqual([]);
});

it("blocks the address an admin opened it by", async () => {
  const server = await testServer({
    dev: false,
    trustProxy: ["127.0.0.1"],
  });
  await server.account("admin");
  await server.account("member");
  const signIn = (username: string, host: string) =>
    server.ask("POST /auth/sign-in", {
      body: { username, password: PASSWORD },
      headers: { "X-Forwarded-Host": host },
    });
  const { settings } = server.services;
  for (const host of ["localhost:8400", "127.0.0.1:8400", "example.com"]) {
    expect((await signIn("admin", host)).status).toBe(200);
  }
  expect((await signIn("member", "8.8.8.8")).status).toBe(200);
  expect(settings.get("network.block")).toEqual([]);

  for (const host of ["192.0.2.7:8400", "192.0.2.7", "[2a00::1]:8400"]) {
    expect((await signIn("admin", host)).status).toBe(200);
  }
  expect(settings.get("network.block")).toEqual(["192.0.2.7", "2a00::1"]);
});

it("reads the gateway of a container", () => {
  const routes = `Iface Destination Gateway Flags RefCnt Use Metric Mask MTU Window IRTT
eth0 00000000 010011AC 0003 0 0 0 00000000 0 0 0
eth0 000011AC 00000000 0001 0 0 0 0000FFFF 0 0 0
`;
  expect(readGateways(routes)).toEqual(["172.17.0.1"]);
});
