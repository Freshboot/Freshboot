import { expect, it } from "vitest";
import {
  networkPresets,
  type Connection,
  type NetworkPolicy,
  type Sites,
} from "../../../types/network.ts";
import type { Test } from "../../../types/tests.ts";
import { MAX_CONNECTIONS } from "../../machines/connections.ts";
import { networkMessage } from "../../machines/machines.ts";
import { person, playHost } from "../lib/machines.ts";
import { testServer } from "../lib/server.ts";
import { openLink } from "../lib/shares.ts";

const connection = (
  id: number,
  more: Partial<Connection> = {},
): Connection => ({
  id,
  at: new Date(Date.UTC(2026, 0, 1, 0, 0, id % 60)).toISOString(),
  protocol: "tcp",
  address: "203.0.113.80",
  port: 443,
  name: "example.com",
  bytesUp: 100,
  bytesDown: 1000,
  allowed: true,
  ...more,
});

async function start(count = 1) {
  const server = await testServer();
  const host = playHost();
  await host.connect(server);
  const me = person(server);
  const test = await me.open(count);
  const ids = test.machines.map(({ id }) => id);
  for (const id of ids) await expect.poll(() => me.state(id)).toBe("ready");
  const say = (machine: string, connections: Connection[], run = 1) =>
    host.event("machine.connections", { machine, run, connections });
  const sites = async (route = `/tests/${test.id}`) =>
    (await me.must(`GET ${route}/sites`)) as Sites;
  return { server, host, me, test, ids, id: ids[0] ?? "", say, sites };
}

it("keeps what a machine connected to and groups it by name", async () => {
  const { me, id, say, sites } = await start();
  say(id, [
    connection(1, { system: false }),
    connection(2, { name: "Example.com", port: 80, system: false }),
    connection(3, {
      name: undefined,
      address: "192.168.1.1",
      allowed: false,
      reason: "Private addresses are blocked",
      bytesUp: 0,
      bytesDown: 0,
      system: false,
    }),
    connection(4, { name: "updates.example.org", system: true }),
  ]);
  await expect.poll(async () => (await sites()).sites.length).toBe(3);
  const found = await sites(`/machines/${id}`);
  expect(found.separated).toBe(true);
  expect(found.sites.find(({ site }) => site === "example.com")).toMatchObject({
    named: true,
    system: false,
    allowed: 2,
    blocked: 0,
    bytesUp: 200,
    bytesDown: 2000,
    ports: [80, 443],
    machines: [id],
  });
  expect(found.sites.find(({ site }) => site === "192.168.1.1")).toMatchObject({
    named: false,
    allowed: 0,
    blocked: 1,
    reason: "Private addresses are blocked",
  });
  expect(found.sites.find(({ system }) => system)?.site).toBe(
    "updates.example.org",
  );

  // Newer news about one takes its place, and only that is new.
  const first = await me.must(`GET /machines/${id}/connections`);
  expect(first.connections).toHaveLength(4);
  say(id, [connection(1, { bytesDown: 5000, system: false })]);
  await expect
    .poll(async () => {
      const more = await me.must(
        `GET /machines/${id}/connections?after=${first.next}`,
      );
      return more.connections.map(
        (one: Connection) => `${one.id} ${one.bytesDown}`,
      );
    })
    .toEqual(["1 5000"]);
  expect((await me.must(`GET /machines/${id}/connections`)).dropped).toBe(0);
});

it("can't say what the system does without a list", async () => {
  const { id, say, sites } = await start();
  say(id, [connection(1)]);
  await expect.poll(async () => (await sites()).sites.length).toBe(1);
  expect((await sites()).separated).toBe(false);
});

it("takes no news about a machine or a run it did not open", async () => {
  const { id, say, sites, me } = await start();
  say("m_nobody", [connection(1)]);
  say(id, [connection(2)], 7);
  say(id, [connection(3)]);
  await expect.poll(async () => (await sites()).sites.length).toBe(1);
  const { connections } = await me.must(`GET /machines/${id}/connections`);
  expect(connections.map((one: Connection) => one.id)).toEqual([3]);
});

it("counts what is more than it keeps", async () => {
  const { id, say, sites } = await start();
  const all = Array.from({ length: MAX_CONNECTIONS + 30 }, (_, at) =>
    connection(at + 1, { name: `site-${at % 3}.example.com` }),
  );
  for (let at = 0; at < all.length; at += 500) {
    say(id, all.slice(at, at + 500));
  }
  await expect
    .poll(async () => (await sites()).dropped, { timeout: 30_000 })
    .toBe(30);
  const found = await sites();
  expect(found.sites.reduce((sum, { allowed }) => sum + allowed, 0)).toBe(
    MAX_CONNECTIONS,
  );
}, 60_000);

it("puts the sites into the download, safe to open", async () => {
  const { server, test, id, say, sites } = await start();
  say(id, [connection(1, { name: "<script>.example" })]);
  await expect.poll(async () => (await sites()).sites.length).toBe(1);
  const response = await fetch(
    `${server.url}/api/v1/tests/${test.id}/download`,
  );
  // The zip stores without compressing, so the texts are in it as they are.
  const zip = Buffer.from(await response.arrayBuffer()).toString("utf8");
  expect(zip).toContain("1-Debian-13/connections.jsonl");
  expect(zip).toContain("&lt;script&gt;.example");
  expect(zip).not.toContain('<td class="wrap"><script>');
});

it("changes every machine of a test at once, also later ones", async () => {
  const { host, me, test, ids } = await start(2);
  const network = { mode: "internet", conditions: networkPresets.slow3g };
  const changed = (await me.must(
    `PUT /tests/${test.id}/network`,
    network,
  )) as Test;
  expect(changed.machines.map((one) => one.network)).toEqual([
    network,
    network,
  ]);
  expect(host.sent("machine.network")).toHaveLength(2);
  const notes = (await me.timeline(test.id)).filter(
    ({ what }) => what === "network",
  );
  expect(notes.map(({ machine, message }) => [machine, message])).toEqual(
    ids.map((id) => [id, "The connection was changed to slow 3G"]),
  );
  const added = await me.must(`POST /tests/${test.id}/machines`, {
    system: "debian-13",
  });
  expect(added.network).toEqual(network);
});

it("notes in the timeline that a machine opened with no network", async () => {
  const { me } = await start(0 + 1);
  const off = await me.open(1, { network: { mode: "off" } });
  await expect
    .poll(async () =>
      (await me.timeline(off.id))
        .filter(({ what }) => what === "network")
        .map(({ message }) => message),
    )
    .toEqual(["The network was turned off"]);
});

it("gives private addresses of one app only to tests of it", async () => {
  const { server, host, me, test, say, id, sites } = await start();
  const everyone = { address: "10.0.0.5", ports: [] };
  await me.must("PATCH /settings", {
    "network.allow": [
      everyone,
      { address: "10.0.0.9", ports: [80], app: "app_other" },
    ],
  });
  const policy = () =>
    (
      host.sent("machine.network").at(-1)?.params as
        { policy: NetworkPolicy } | undefined
    )?.policy.allow;
  await expect.poll(policy).toEqual([everyone]);
  await expect
    .poll(async () => (await me.machine(id)).privateAccess)
    .toEqual([everyone]);

  // A shared result only says it when the link shows the sites.
  say(id, [connection(1)]);
  await expect.poll(async () => (await sites()).sites.length).toBe(1);
  const link = async (shows: string[]) => {
    const made = await me.must("POST /shares", {
      kind: "result",
      test: test.id,
      shows,
    });
    return openLink(server, made.link);
  };
  const without = await link([]);
  expect((await without.of(`GET /machines/${id}/sites`)).status).toBe(404);
  const guest = await link(["sites"]);
  const answer = await guest.of(`GET /machines/${id}/sites`);
  expect((answer.body as Sites).sites[0]?.site).toBe("example.com");
  expect(JSON.stringify((await guest.of("GET ")).body)).not.toContain(
    "10.0.0.5",
  );
});

it("says what a change did in words", () => {
  const of = (conditions: object, mode: "internet" | "off" = "internet") =>
    networkMessage({ mode, conditions });
  expect(of({})).toBe("The network works normally");
  expect(of({}, "off")).toBe("The network was turned off");
  expect(of(networkPresets.offline)).toBe(
    "The connection was changed to offline",
  );
  expect(of({ delayMs: 200, lossPercent: 3 })).toBe(
    "The connection was changed to 200 ms delay, 3% loss",
  );
});
