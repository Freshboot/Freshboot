import { randomBytes } from "node:crypto";
import { WebSocket } from "ws";
import type { z } from "zod";
import { HostFacts, type Host } from "../../types/api.ts";
import {
  Envelope,
  hostEvents,
  hostMethods,
  type Hello,
  type HostEvent,
  type HostEventData,
  type HostMethod,
  type HostParams,
  type HostResult,
} from "../../types/host-protocol.ts";
import { Problem } from "../http/errors.ts";
import { log } from "../log.ts";

const PING_MS = 15_000;
const REQUEST_MS = 30_000;
/** How long requests wait for a lost host to come back with the answer. */
const LOST_MS = 5 * 60_000;

interface Waiting {
  method: HostMethod;
  resolve: (result: unknown) => void;
  reject: (problem: Problem) => void;
}

interface Hooks {
  changed(host: RemoteHost): void;
  event<E extends HostEvent>(
    host: RemoteHost,
    event: E,
    data: HostEventData<E>,
  ): void;
}

/** One host as the server sees it. It outlives single connections. */
export class RemoteHost {
  readonly id: string;
  readonly name: string;
  private readonly hooks: Hooks;
  private readonly waiting = new Map<string, Waiting>();
  private socket: WebSocket | null = null;
  private givingUp: NodeJS.Timeout | undefined;
  private view: Omit<Host, "id" | "name">;

  constructor(id: string, name: string, hooks: Hooks) {
    this.id = id;
    this.name = name;
    this.hooks = hooks;
    this.view = {
      state: "never_connected",
      since: null,
      protocol: null,
      facts: null,
      health: null,
      systems: [],
    };
  }

  get connected(): boolean {
    return this.socket !== null;
  }

  /** What the API says about this host. */
  toJSON(): Host {
    return { id: this.id, name: this.name, ...this.view };
  }

  private update(change: Partial<typeof this.view>) {
    this.view = { ...this.view, ...change };
    this.hooks.changed(this);
  }

  /** Takes a connection that said hello. It replaces an older one. */
  attach(socket: WebSocket, hello: Hello, protocol: number): void {
    const old = this.socket;
    this.socket = socket;
    old?.close(1000, "The host connected again");
    clearTimeout(this.givingUp);

    const unfinished = new Set(hello.unfinished);
    this.giveUp((id) => !unfinished.has(id));

    let alive = true;
    socket.on("pong", () => (alive = true));
    const ping = setInterval(() => {
      if (!alive) return socket.terminate();
      alive = false;
      socket.ping();
    }, PING_MS);
    socket.on("message", (data, isBinary) => {
      if (this.socket === socket) this.receive(socket, data, isBinary);
    });
    socket.on("close", () => {
      clearInterval(ping);
      if (this.socket !== socket) return;
      this.socket = null;
      this.givingUp = setTimeout(() => this.giveUp(), LOST_MS);
      this.givingUp.unref();
      log.warn("a host was lost", { host: this.id });
      this.update({ state: "lost", since: new Date().toISOString() });
    });

    log.info("a host connected", { host: this.id, version: hello.version });
    this.update({
      state: "connected",
      since: new Date().toISOString(),
      protocol,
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
    { timeoutMs = REQUEST_MS } = {},
  ): Promise<HostResult<M>> {
    const { socket } = this;
    if (!socket) {
      return Promise.reject(
        new Problem("host_lost", `${this.name} is not connected`),
      );
    }
    const id = randomBytes(12).toString("base64url");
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
    socket.send(JSON.stringify({ type: "request", id, method, params }));
    return promise.finally(() => {
      clearTimeout(timer);
      this.waiting.delete(id);
    });
  }

  /** Lets nobody wait any longer. The socket is closed by the server. */
  close(): void {
    clearTimeout(this.givingUp);
    this.giveUp();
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
      waiting.reject(new Problem(message.error.code, message.error.message));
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
