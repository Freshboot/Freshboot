import { expect, it, onTestFinished } from "vitest";
import { EventBus } from "../../events/bus.ts";
import { testHost, testServer } from "../lib/server.ts";

/** Reads an event stream until enough events came. */
async function read(
  url: string,
  count: number,
  lastId?: string,
  headers: Record<string, string> = {},
) {
  const stop = new AbortController();
  onTestFinished(() => stop.abort());
  const response = await fetch(url, {
    signal: stop.signal,
    headers: { ...headers, ...(lastId && { "Last-Event-ID": lastId }) },
  });
  const events: { id: string; event: string; data: unknown }[] = [];
  let text = "";
  const body = response.body?.pipeThrough(new TextDecoderStream());
  for await (const chunk of body ?? []) {
    text += chunk;
    const blocks = text.split("\n\n");
    text = blocks.pop() ?? "";
    for (const block of blocks) {
      const [, id, event, data] =
        /^id: (.*)\nevent: (.*)\ndata: (.*)$/.exec(block) ?? [];
      if (id && event && data)
        events.push({ id, event, data: JSON.parse(data) });
    }
    if (events.length >= count) break;
  }
  return events;
}

it("sends news as it happens and what was missed", async () => {
  const server = await testServer();
  const url = `${server.url}/api/v1/events`;
  const reading = read(url, 2);
  await expect.poll(() => server.services.events["listeners"].size).toBe(1);
  await testHost(server);
  const [first, second] = await reading;
  expect(first?.event).toBe("reset");
  expect(second).toMatchObject({
    event: "host.changed",
    data: { id: "builtin", state: "connected" },
  });

  const missed = await read(url, 1, first?.id);
  expect(missed[0]).toEqual(second);
  const lost = await read(url, 1, "old-1");
  expect(lost[0]?.event).toBe("reset");
});

it("gives news only to whom it is for, and ends with the session", async () => {
  const { account, services, url } = await testServer({ dev: false });
  const [admin, ada, bob] = [
    await account("admin"),
    await account("viewer", "ada"),
    await account("viewer", "bob"),
  ];
  const { events, users, sessions } = services;
  const start = events.lastId;
  // They read until the stream ends.
  const reading = [admin, ada, bob].map(({ headers }) =>
    read(`${url}/api/v1/events`, Infinity, start, headers),
  );
  await expect.poll(() => events["listeners"].size).toBe(3);
  users.change(ada.user.id, { email: "ada@example.com" });
  services.settings.change({ "sessions.idleDays": 3 });
  for (const { user } of [admin, ada, bob]) sessions.endAll(user.id);
  const names = (await Promise.all(reading)).map((all) =>
    all.map(({ event }) => event),
  );
  expect(names).toEqual([["user.changed"], ["user.changed"], []]);
  expect(events["listeners"].size).toBe(0);

  // Coming back as somebody else does not show what was missed.
  const later = await read(
    `${url}/api/v1/events`,
    1,
    "old-1",
    bob.signIn().headers,
  );
  expect(later.map(({ event }) => event)).toEqual(["reset"]);
});

it("only remembers so much", () => {
  const bus = new EventBus();
  const start = bus.lastId;
  const host = { id: "a" } as never;
  bus.publish("host.changed", host);
  expect(bus.since(start)).toHaveLength(1);
  expect(bus.since(bus.lastId)).toEqual([]);
  for (let i = 0; i < 1000; i++) bus.publish("host.changed", host);
  expect(bus.since(start)).toBeNull();
});

it("does not mind news between the end of a session and the end of its stream", async () => {
  const { account, services, url } = await testServer({ dev: false });
  const admin = await account("admin");
  const { events, sessions, users } = services;
  const reading = read(`${url}/api/v1/events`, Infinity, undefined, {
    ...admin.headers,
  });
  await expect.poll(() => events["listeners"].size).toBe(1);
  sessions.endAll(admin.user.id);
  // The connection is not closed yet, so the stream still listens.
  expect(events["listeners"].size).toBe(1);
  users.change(admin.user.id, { email: "alex@example.com" });
  const names = (await reading).map(({ event }) => event);
  expect(names).toEqual(["reset"]);
  await expect.poll(() => events["listeners"].size).toBe(0);
});
