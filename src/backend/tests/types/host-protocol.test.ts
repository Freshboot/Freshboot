import fs from "node:fs";
import { describe, expect, it } from "vitest";
import type { z } from "zod";
import {
  Envelope,
  hostEvents,
  hostMethods,
  serverMethods,
} from "../../../types/host-protocol.ts";
import {
  MachineState,
  machineTransitions,
  mayFollow,
} from "../../../types/machines.ts";

interface Example {
  from: "server" | "host";
  method?: string;
  request?: unknown;
  more?: unknown[];
  responses?: unknown[];
  event?: string;
  events?: unknown[];
}

const folder = new URL("../../../../protocol/", import.meta.url);
const readJson = (name: string) =>
  JSON.parse(fs.readFileSync(new URL(name, folder), "utf8"));
const names = fs
  .readdirSync(new URL("examples/", folder))
  .map((file) => file.replace(/\.json$/, ""));
const example = (name: string): Example => readJson(`examples/${name}.json`);

const methods: Record<string, { params: z.ZodType; result: z.ZodType }> = {
  ...hostMethods,
  ...serverMethods,
};
const events: Record<string, z.ZodType> = hostEvents;

/** Reads an envelope and expects that nothing gets lost on the way. */
function envelope<T extends Envelope["type"]>(value: unknown, type: T) {
  const read = Envelope.parse(value);
  expect(read).toEqual(value);
  expect(read.type).toBe(type);
  return read as Extract<Envelope, { type: T }>;
}

describe("the example files", () => {
  it("cover every method and event and nothing else", () => {
    expect(names.sort()).toEqual(
      [...Object.keys(methods), ...Object.keys(events)].sort(),
    );
  });

  it.each(Object.entries(methods))("%s", (name, { params, result }) => {
    const one = example(name);
    expect(one.method).toBe(name);
    expect(one.from).toBe(name in hostMethods ? "server" : "host");
    for (const value of [one.request, ...(one.more ?? [])]) {
      const request = envelope(value, "request");
      expect(request.method).toBe(name);
      expect(params.parse(request.params)).toEqual(request.params);
    }
    expect(one.responses?.length).toBeGreaterThan(0);
    for (const value of one.responses ?? []) {
      const response = envelope(value, "response");
      if (response.error) continue;
      expect(result.parse(response.result)).toEqual(response.result);
    }
  });

  it.each(Object.entries(events))("%s", (name, type) => {
    const one = example(name);
    expect(one.events?.length).toBeGreaterThan(0);
    for (const value of one.events ?? []) {
      const { event, data } = envelope(value, "event");
      expect(event).toBe(name);
      expect(type.parse(data)).toEqual(data);
    }
  });
});

describe("a newer side", () => {
  it("may send fields this version does not know", () => {
    const { params } = example("hello").request as { params: object };
    const read = serverMethods.hello.params.parse({ ...params, later: true });
    expect(read).toEqual(params);
  });
});

describe("machine states", () => {
  const states = (example("machine.state").events ?? []).map(
    (value) => (value as { data: Record<string, unknown> }).data,
  );

  it("have the same table as the Go side", () => {
    expect(machineTransitions).toEqual(readJson("states.json"));
  });

  it("all have an example", () => {
    expect([...new Set(states.map(({ state }) => state))].sort()).toEqual(
      Object.keys(machineTransitions).sort(),
    );
  });

  it("only call an app opened with a window as proof", () => {
    const opened = states.find(({ state }) => state === "opened");
    expect(MachineState.safeParse(opened).success).toBe(true);
    const { window: _, ...unproven } = opened ?? {};
    expect(MachineState.safeParse(unproven).success).toBe(false);
  });

  it("only call a machine closed after closing it", () => {
    const before = Object.keys(machineTransitions).filter((state) =>
      mayFollow(state as keyof typeof machineTransitions, "closed"),
    );
    expect(before).toEqual(["closing"]);
  });
});
