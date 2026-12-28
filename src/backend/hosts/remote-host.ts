import { WebSocket } from "ws";
import type { z } from "zod";
import { HostFacts, type Host } from "../../types/api.ts";
import {
  Envelope,
  MAX_SYSTEMS,
  OLDEST_PROTOCOL,
  PROTOCOL_VERSION,
  hostEvents,
  hostMethods,
  type Hello,
  type HostEvent,
  type HostEventData,
  type HostMethod,
  type HostParams,
  type HostResult,
} from "../../types/host-protocol.ts";
import { version } from "../config.ts";
import { newId } from "../crypto/tokens.ts";
import { Problem } from "../http/errors.ts";
import { keepAlive } from "../http/sockets.ts";
import { log } from "../log.ts";
import { updateCommand } from "./join-command.ts";
import type { HostRow } from "./tables.ts";

const REQUEST_MS = 30_000;
/** How long requests wait for a lost host to come back with the answer. */
const LOST_MS = 5 * 60_000;
/** Clocks that differ less than this count as equal. */
const CLOCK_MS = 2000;

interface Waiting {
  method: HostMethod;
  resolve: (result: unknown) => void;
  reject: (problem: Problem) => void;
}

interface Hooks {
  /** What this server runs from, for the command that updates a host. */
  image: string;
  changed(host: RemoteHost): void;
  lost(host: RemoteHost): void;
  event<E extends HostEvent>(
    host: RemoteHost,
    event: E,
    data: HostEventData<E>,
  ): void;
}

/** What an admin decides about a host. */
type Choices = Pick<Host, "name" | "enabled" | "maxMachines">;

const numbersOf = (text: string) =>
  /^\d+\.\d+\.\d+/.exec(text)?.[0].split(".").map(Number);

/** Whether the first version is older. Undefined when nobody can tell. */
function isOlder(one: string, other: string): boolean | undefined {
  const [a, b] = [numbersOf(one), numbersOf(other)];
  const at = a?.findIndex((number, i) => number !== b?.[i]);
  if (!a || !b || at === undefined || at < 0) return undefined;
  return a[at]! < b[at]!;
}

/** Which side needs an update, if any. */
function updateFor(
  hello: Pick<Hello, "protocol" | "oldest" | "version">,
  image: string,
): Host["update"] {
  const host = { of: "host", command: updateCommand(image) } as const;
  const server = { of: "server", command: null } as const;
  if (hello.protocol < OLDEST_PROTOCOL) return { ...host, needed: true };
  if (hello.oldest > PROTOCOL_VERSION) return { ...server, needed: true };
  const older = isOlder(hello.version, version);
  if (older === undefined) return null;
  return { ...(older ? host : server), needed: false };
}

/** One host as the server sees it. It outlives single connections. */
export class RemoteHost {
  readonly id: string;
  /**
   * The server has compared what it knows with this host since it connected.
   * Before that nobody can say what runs there.
   */
  settled = false;
  /** Goes up with every connection, to tell news of an old one apart. */
  connection = 0;
  /** Where it connected from last. Null for the one in this container. */
  address: string | null;
  private choices: Choices;
  private readonly hooks: Hooks;
  private readonly waiting = new Map<string, Waiting>();
  private socket: WebSocket | null = null;
  private givingUp: NodeJS.Timeout | undefined;
  private view: Omit<Host, "id" | keyof Choices>;
  /** How far the clock of the host is behind ours. */
  private behindMs = 0;

  constructor(row: HostRow, hooks: Hooks) {
    this.id = row.id;
    this.address = row.joinedFrom;
    this.choices = {
      name: row.name,
      enabled: row.enabled,
      maxMachines: row.maxMachines,
    };
    this.hooks = hooks;
    this.view = {
      state: row.lastSeenAt ? "lost" : "never_connected",
      since: row.lastSeenAt,
      protocol: null,
      update: null,
      joinedAt: row.joinedAt,
      joinedFrom: row.joinedFrom,
      facts: row.facts,
      health: row.health,
      systems: row.systems,
    };
  }

  get name(): string {
    return this.choices.name;
  }

  get connected(): boolean {
    return this.socket !== null;
  }

  /** What the API says about this host. */
  toJSON(): Host {
    return { id: this.id, ...this.choices, ...this.view };
  }

  choose(choices: Partial<Choices>): void {
    this.choices = { ...this.choices, ...choices };
    this.hooks.changed(this);
  }

  /** A time the host said, on the clock of the server. */
  ourTime(time: string): string {
    return new Date(Date.parse(time) + this.behindMs).toISOString();
  }

  private update(change: Partial<typeof this.view>) {
    this.view = { ...this.view, ...change };
    this.hooks.changed(this);
  }

  /** Takes a connection that said hello. It replaces an older one. */
  attach(
    socket: WebSocket,
    hello: Hello,
    protocol: number,
    address: string,
  ): void {
    this.address = address;
    const old = this.socket;
    this.socket = socket;
    this.settled = false;
    this.connection += 1;
    const behind = Date.now() - Date.parse(hello.time);
    this.behindMs = Math.abs(behind) > CLOCK_MS ? behind : 0;
    old?.close(1000, "The host connected again");
    clearTimeout(this.givingUp);

    const unfinished = new Set(hello.unfinished);
    this.giveUp((id) => !unfinished.has(id));

    keepAlive(socket);
    socket.on("message", (data, isBinary) => {
      if (this.socket === socket) this.receive(socket, data, isBinary);
    });
    socket.on("close", () => {
      if (this.socket !== socket) return;
      this.socket = null;
      this.settled = false;
      this.giveUpLater();
      log.warn("a host was lost", { host: this.id });
      this.update({ state: "lost", since: new Date().toISOString() });
      this.hooks.lost(this);
    });

    log.info("a host connected", { host: this.id, version: hello.version });
    this.update({
      state: "connected",
      since: new Date().toISOString(),
      protocol,
      update: updateFor(hello, this.hooks.image),
      facts: HostFacts.parse(hello),
      health: null,
    });
  }

  /** Loads the lists that events only send changes for. */
  async refresh(): Promise<void> {
    const { systems } = await this.request("systems.list", {});
    this.update({ systems });
  }

  /**
   * Asks the host for something. Fails with a Problem that has the host's code,
   * or host_lost when nobody knows if it happened.
   */
  request<M extends HostMethod>(
    method: M,
    params: HostParams<M>,
    { timeoutMs = REQUEST_MS, id = newId("s") } = {},
  ): Promise<HostResult<M>> {
    const { socket } = this;
    if (!socket) {
      return Promise.reject(
        new Problem("host_lost", `${this.name} is not connected`),
      );
    }
    const answer = this.wait(id, method, timeoutMs);
    socket.send(JSON.stringify({ type: "request", id, method, params }));
    return answer;
  }

  /**
   * Waits for the answer to a request that was sent before the server
   * restarted. The next hello tells if the host still knows it.
   */
  resume<M extends HostMethod>(
    id: string,
    method: M,
    timeoutMs: number,
  ): Promise<HostResult<M>> {
    if (!this.connected) this.giveUpLater();
    return this.wait(id, method, timeoutMs);
  }

  private wait<M extends HostMethod>(
    id: string,
    method: M,
    timeoutMs: number,
  ): Promise<HostResult<M>> {
    const { promise, resolve, reject } = Promise.withResolvers<HostResult<M>>();
    const timer = setTimeout(
      () =>
        this.waiting
          .get(id)
          ?.reject(
            new Problem("timed_out", `${this.name} did not answer in time`),
          ),
      timeoutMs,
    );
    this.waiting.set(id, {
      method,
      resolve: resolve as (result: unknown) => void,
      reject,
    });
    return promise.finally(() => {
      clearTimeout(timer);
      this.waiting.delete(id);
    });
  }

  /** Lets nobody wait any longer. The socket is closed by the server. */
  close(): void {
    clearTimeout(this.givingUp);
    this.socket = null;
    this.settled = false;
    this.giveUp();
  }

  private giveUpLater() {
    clearTimeout(this.givingUp);
    this.givingUp = setTimeout(() => this.giveUp(), LOST_MS).unref();
  }

  private giveUp(which: (id: string) => boolean = () => true) {
    for (const [id, { reject }] of this.waiting) {
      if (which(id)) {
        reject(
          new Problem("host_lost", `The connection to ${this.name} broke`),
        );
      }
    }
  }

  private receive(
    socket: WebSocket,
    data: WebSocket.RawData,
    isBinary: boolean,
  ) {
    const message = isBinary ? null : readEnvelope(data);
    if (!message) {
      log.warn("a host sent something unreadable", { host: this.id });
      socket.close(1008, "Unreadable message");
      return;
    }
    switch (message.type) {
      case "response":
        return this.answered(message);
      case "event":
        return this.happened(message.event, message.data);
      case "request":
        socket.send(
          JSON.stringify({
            type: "response",
            id: message.id,
            error: {
              code: "unknown_method",
              message: `This server does not know ${message.method}`,
            },
          }),
        );
    }
  }

  private answered(message: Extract<Envelope, { type: "response" }>) {
    // An answer to a request that already timed out has nobody waiting.
    const waiting = this.waiting.get(message.id);
    if (!waiting) return;
    if (message.error) {
      const { code, message: text, details } = message.error;
      waiting.reject(new Problem(code, text, { details }));
      return;
    }
    const type: z.ZodType = hostMethods[waiting.method].result;
    const result = type.safeParse(message.result ?? {});
    if (result.success) return waiting.resolve(result.data);
    this.wrong(waiting.method, result.error);
    waiting.reject(new Problem("internal", `${this.name} sent a wrong answer`));
  }

  private happened(event: string, data: unknown) {
    // A newer host may send events this server does not know.
    if (!Object.hasOwn(hostEvents, event)) return;
    const name = event as HostEvent;
    const type: z.ZodType = hostEvents[name];
    const result = type.safeParse(data);
    if (!result.success) return this.wrong(event, result.error);
    if (name === "host.health") {
      this.update({ health: result.data as HostEventData<"host.health"> });
    } else if (name === "systems.changed") {
      const { system } = result.data as HostEventData<"systems.changed">;
      const { systems } = this.view;
      // Only a broken host has so many, and it must not fill the memory.
      if (
        systems.length >= MAX_SYSTEMS &&
        !systems.some(({ id }) => id === system.id)
      ) {
        return;
      }
      const others = this.view.systems.filter(({ id }) => id !== system.id);
      const place = this.view.systems.findIndex(({ id }) => id === system.id);
      this.update({
        systems: others.toSpliced(place < 0 ? others.length : place, 0, system),
      });
    }
    this.hooks.event(this, name, result.data as HostEventData<typeof name>);
  }

  private wrong(what: string, error: z.ZodError) {
    log.warn("a host sent wrong data", {
      host: this.id,
      what,
      issues: error.issues.slice(0, 3).map(({ path, message }) => ({
        path: path.join("."),
        message,
      })),
    });
  }
}

/** Reads one message of the control socket, or null when it is not one. */
export function readEnvelope(data: WebSocket.RawData): Envelope | null {
  try {
    return Envelope.parse(JSON.parse(data.toString()));
  } catch {
    return null;
  }
}
