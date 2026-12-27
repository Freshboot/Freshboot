import { createHash } from "node:crypto";
import { once } from "node:events";
import { WebSocket } from "ws";
import type {
  Artifact,
  GrowingRecording,
} from "../../../types/host-protocol.ts";
import type { MachineState } from "../../../types/machines.ts";
import type { System } from "../../../types/systems.ts";
import type { Machine, Test, TimelineEntry } from "../../../types/tests.ts";
import {
  FrameType,
  readFrame,
  writeFrame,
  type ScreenControl,
  type ViewerFrame,
} from "../../../types/screen-protocol.ts";
import { Problem } from "../../http/errors.ts";
import { testHost, type TestServer } from "./server.ts";

export const debian: System = {
  id: "debian-13",
  name: "Debian 13",
  family: "linux",
  version: "13",
  form: "desktop",
  state: "ready",
  sizes: [
    { cpus: 2, memoryMb: 2048 },
    { cpus: 4, memoryMb: 8192 },
  ],
  licenses: [],
};

type NewState = MachineState extends infer S
  ? S extends MachineState
    ? Omit<S, "machine" | "run" | "at">
    : never
  : never;
type Answer = (params: never, id: string) => unknown;

/** The answer when there is nothing more to say. */
const nothing = {};
let clock = 0;

/**
 * A host for tests that keeps its machines when the connection breaks, like the
 * real one. `answers` replaces what it does for a method.
 */
export function playHost({
  systems = [debian],
  answers = {} as Record<string, Answer>,
  hello = {},
  token = undefined as string | undefined,
} = {}) {
  const machines = new Map<string, { run: number; states: MachineState[] }>();
  const files = new Map<string, { artifact: Artifact; content: Buffer }>();
  /** Recordings that are being made. */
  const growing = new Map<
    string,
    { about: GrowingRecording; content: Buffer }
  >();
  /** Screen streams that were opened, the newest last. */
  const screens: { socket: WebSocket; got: Buffer[] }[] = [];
  let link: Awaited<ReturnType<typeof testHost>> | null = null;
  let server: TestServer;

  const say = (machine: string, state: NewState) => {
    const here = machines.get(machine);
    if (!here) throw new Error(`no machine ${machine}`);
    clock = Math.max(clock + 1, Date.now());
    const full = {
      ...state,
      machine,
      run: here.run,
      at: new Date(clock).toISOString(),
    } as MachineState;
    here.states.push(full);
    link?.event("machine.state", full);
  };
  const start = (machine: string, run: number) => {
    machines.set(machine, { run, states: [] });
    say(machine, { state: "starting" });
    say(machine, { state: "ready" });
  };
  const stop = (machine: string, reason: "asked" | "idle" = "asked") => {
    say(machine, { state: "closing", reason });
    say(machine, { state: "closed" });
  };
  const missing = new Problem("not_found", "There is no such machine");

  /** Leaves a file behind for the server to fetch. */
  const keep = (machine: string, kind: Artifact["kind"], content: Buffer) => {
    const artifact: Artifact = {
      id: `a_${++clock}`,
      machine,
      run: machines.get(machine)?.run ?? 1,
      kind,
      name: `${kind}.bin`,
      type: "text/html",
      size: content.length,
      sha256: createHash("sha256").update(content).digest("hex"),
      at: new Date().toISOString(),
    };
    files.set(artifact.id, { artifact, content });
    link?.event("artifact.ready", { artifact });
    return artifact;
  };

  /** Starts a recording, which grows until it is finished or dropped. */
  const record = (machine: string) => {
    const id = `a_${++clock}`;
    const run = machines.get(machine)?.run ?? 1;
    const at = new Date().toISOString();
    const about = { artifact: id, machine, run, at };
    const one: { about: GrowingRecording; content: Buffer } = {
      about,
      content: Buffer.alloc(0),
    };
    growing.set(id, one);
    link?.event("recording.started", about);
    return {
      id,
      set(content: Buffer) {
        one.content = content;
      },
      finish(content = one.content, more: Partial<Artifact> = {}) {
        growing.delete(id);
        const artifact: Artifact = {
          id,
          machine,
          run,
          kind: "recording",
          name: "screen.mp4",
          type: "video/mp4",
          size: content.length,
          sha256: createHash("sha256").update(content).digest("hex"),
          at,
          ...more,
        };
        files.set(id, { artifact, content });
        link?.event("artifact.ready", { artifact });
      },
      drop() {
        growing.delete(id);
        link?.event("artifact.dropped", { artifact: id });
      },
    };
  };

  const own: Record<string, Answer> = {
    "systems.list": () => ({ systems }),
    "machine.list": () => ({
      machines: [...machines.values()].map(({ states }) => ({
        system: "debian-13",
        states,
      })),
    }),
    "machine.open": ({ machine }: { machine: string }) => {
      start(machine, 1);
      return nothing;
    },
    "machine.close": ({ machine }: { machine: string }) => {
      if (!machines.has(machine)) return missing;
      stop(machine);
      machines.delete(machine);
      return nothing;
    },
    "machine.wipe": ({ machine }: { machine: string }) => {
      const run = (machines.get(machine)?.run ?? 0) + 1;
      stop(machine);
      start(machine, run);
      return { run };
    },
    "machine.limits": () => nothing,
    "machine.network": () => nothing,
    "machine.input": () => nothing,
    "machine.exec": ({ command }: { command: string }) => ({
      exitCode: 0,
      stdout: command,
      stderr: "",
      truncated: false,
    }),
    "machine.screenshot": ({ machine }: { machine: string }) => ({
      artifact: keep(machine, "screenshot", Buffer.from("a picture")),
    }),
    "artifact.list": () => ({
      artifacts: [...files.values()].map(({ artifact }) => artifact),
      recording: [...growing.values()].map(({ about }) => about),
    }),
    "artifact.delete": ({ artifact }: { artifact: string }) => {
      files.delete(artifact);
      return nothing;
    },
    "stream.open": ({
      token,
      target,
    }: {
      token: string;
      target: { kind: string; artifact: string; offset: number };
    }) => {
      const socket = new WebSocket(`${server.ws}/host/v1/stream/${token}`, {
        headers: link?.headers ?? {},
      });
      socket.on("error", () => {});
      if (target.kind === "screen" || target.kind === "build") {
        const screen = { socket, got: [] as Buffer[] };
        screens.push(screen);
        socket.on("message", (data: Buffer) => screen.got.push(data));
      } else {
        const content =
          files.get(target.artifact)?.content ??
          growing.get(target.artifact)?.content ??
          Buffer.from("a file");
        const part = content.subarray(target.offset ?? 0);
        const sha256 = createHash("sha256").update(part).digest("hex");
        socket.on("open", () => {
          socket.send(part);
          const size = part.length;
          socket.send(JSON.stringify({ type: "end", size, sha256 }));
          socket.close(1000);
        });
      }
      return nothing;
    },
  };

  return {
    machines,
    files,
    screens,
    say,
    stop,
    keep,
    record,
    growing,
    token,
    /** Requests of the current connection with one method. */
    sent: (method: string) =>
      (link?.sent ?? []).filter((request) => request.method === method),
    event: (...news: Parameters<NonNullable<typeof link>["event"]>) =>
      link?.event(...news),
    reply: (id: string, answer: { result: object } | { error: object }) =>
      link?.send({ type: "response", id, ...answer }),
    async connect(to: TestServer, unfinished: string[] = [], settle = true) {
      server = to;
      const settled = settle && once(to.services.hosts.news, "settled");
      link = await testHost(to, {
        answers: { ...own, ...answers },
        hello,
        unfinished,
        // It has to hear what happens before that too.
        settle: false,
        ...(token !== undefined && { token }),
      });
      await settled;
    },
    drop() {
      link?.socket.terminate();
      link = null;
    },
  };
}

type Headers = Record<string, string>;

/** Calls the API as one person. */
export function person(server: TestServer, headers: Headers = {}) {
  const ask = async (route: string, body?: unknown) =>
    server.ask(route, { headers, ...(body !== undefined && { body }) });
  const must = async (route: string, body?: unknown) => {
    const answer = await ask(route, body);
    if (answer.status >= 300) {
      throw new Error(`${route}: ${JSON.stringify(answer.body)}`);
    }
    return answer.body;
  };
  return {
    server,
    headers,
    ask,
    must,
    /** Opens a test with some machines. */
    open: (count = 1, more: object = {}): Promise<Test> =>
      must("POST /tests", {
        name: "A test",
        systems: Array.from({ length: count }, () => ({ system: "debian-13" })),
        ...more,
      }),
    machine: (id: string): Promise<Machine> => must(`GET /machines/${id}`),
    /** Where a machine is, like "ready" or "lost ready". */
    state: async (id: string) => {
      const { state, lost } = (await must(`GET /machines/${id}`)) as Machine;
      return `${lost ? "lost " : ""}${state.state}`;
    },
    timeline: async (test: string) => {
      const { items } = await must(`GET /tests/${test}/timeline?limit=200`);
      return items as TimelineEntry[];
    },
  };
}

/** A browser that shows the screen of a machine. */
export async function openScreen(
  server: TestServer,
  machine: string,
  headers: Headers = {},
  /** The shared link it comes from. */
  share?: string,
) {
  const from = share === undefined ? "" : `shared/${share}/`;
  const url = `${server.ws}/ws/v1/${from}machines/${machine}/screen`;
  const socket = new WebSocket(url, { headers });
  const frames: Buffer[] = [];
  const said: ScreenControl[] = [];
  let code: number | undefined;
  socket.on("message", (data: Buffer) => {
    const isControl = data[0] === FrameType.control;
    const frame = isControl ? readFrame(data) : null;
    if (frame?.type === "control") said.push(frame.control);
    else frames.push(data);
  });
  socket.on("close", (closed) => (code = closed));
  await once(socket, "open");
  return {
    socket,
    /** What came from the machine. */
    frames,
    said,
    send: (frame: ViewerFrame) => socket.send(writeFrame(frame)),
    /** The newest message about who is in control. */
    access: () => said.findLast(({ type }) => type === "access"),
    closeCode: () => code,
  };
}
