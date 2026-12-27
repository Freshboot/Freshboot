import { expect, it, onTestFinished } from "vitest";
import { EventBus } from "../../events/bus.ts";
import { testHost, testServer } from "../lib/server.ts";

/** Reads an event stream until enough events came. */
async function read(url: string, count: number, lastId?: string) {
  const stop = new AbortController();
  onTestFinished(() => stop.abort());
  const response = await fetch(url, {
    signal: stop.signal,
    headers: lastId ? { "Last-Event-ID": lastId } : {},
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
