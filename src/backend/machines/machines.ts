import { and, eq } from "drizzle-orm";
import type { HostEventData, HostParams } from "../../types/host-protocol.ts";
import type { MachineState } from "../../types/machines.ts";
import {
  networkPresets,
  type NetworkPolicy,
  type NetworkPreset,
} from "../../types/network.ts";
import type { Machine } from "../../types/tests.ts";
import { atomic } from "../db/database.ts";
import type { HostRegistry } from "../hosts/registry.ts";
import type { RemoteHost } from "../hosts/remote-host.ts";
import { Problem } from "../http/errors.ts";
import { log } from "../log.ts";
import type { Settings } from "../settings/settings.ts";
import type { NetworkRules } from "./network.ts";
import type { Records } from "./records.ts";
import { timeline, type MachineRow } from "./tables.ts";

/** What a desktop starts with. The viewer asks for its own size later. */
const DISPLAY = { width: 1280, height: 800 };
const WIPE_MS = 60_000;

const presetNames: Record<NetworkPreset, string> = {
  offline: "offline",
  slow3g: "slow 3G",
  "4g": "4G",
  badWifi: "bad Wi-Fi",
  satellite: "satellite",
};

/** What the timeline says about a network. */
export function networkMessage({
  mode,
  conditions,
}: Machine["network"]): string {
  if (mode === "off") return "The network was turned off";
  const { offline, delayMs, jitterMs, lossPercent, downKbps, upKbps } =
    conditions;
  const own = [
    offline && "offline",
    delayMs && `${delayMs} ms delay`,
    jitterMs && `${jitterMs} ms jitter`,
    lossPercent && `${lossPercent}% loss`,
    downKbps && `${downKbps} kbps down`,
    upKbps && `${upKbps} kbps up`,
  ].filter(Boolean);
  if (own.length === 0) return "The network works normally";
  const same = (preset: object) =>
    JSON.stringify(Object.entries(preset).sort()) ===
    JSON.stringify(
      Object.entries(conditions)
        .filter(([, value]) => value !== undefined)
        .sort(),
    );
  const preset = (Object.keys(networkPresets) as NetworkPreset[]).find((name) =>
    same(networkPresets[name]),
  );
  return `The connection was changed to ${preset ? presetNames[preset] : own.join(", ")}`;
}

/** Adds the private addresses a machine can reach with these rules. */
function withAccess(
  { about }: MachineRow,
  { mode, allow }: NetworkPolicy,
): MachineRow["about"] {
  const before = about?.privateAccess ?? [];
  if (mode === "off" || allow.length === 0) return about;
  const all = new Map(
    [...before, ...allow].map((entry) => [JSON.stringify(entry), entry]),
  );
  if (all.size === before.length) return about;
  return {
    app: null,
    hostName: null,
    systemBuiltAt: null,
    ...about,
    privateAccess: [...all.values()],
  };
}

const now = () => new Date().toISOString();
const later = (a: string, b: string) => (a > b ? a : b);
const secondsAfter = (time: string, seconds: number) =>
  new Date(Date.parse(time) + seconds * 1000).toISOString();

type EarlyFile = NonNullable<HostParams<"machine.open">["file"]>;

interface Parts {
  records: Records;
  hosts: HostRegistry;
  settings: Settings;
  rules: NetworkRules;
}

/**
 * The only place that changes the state of a machine. It follows what hosts
 * say and never guesses: what a host did not say yet did not happen.
 */
export class Machines {
  private readonly records: Records;
  private readonly hosts: HostRegistry;
  private readonly settings: Settings;
  private readonly rules: NetworkRules;
  /** The connection of each host whose list was compared, by host. */
  private readonly compared = new Map<string, number>();
  /** States that came before the list, by host. */
  private readonly early = new Map<
    string,
    { connection: number; states: MachineState[] }
  >();
  /** Machines with a request to open on the way. */
  private readonly opening = new Set<string>();
  /** Machines that close only to start over. */
  private readonly wiping = new Set<string>();
  /** Finds the file that should be copied while a machine starts. */
  private fileFor: ((row: MachineRow) => EarlyFile | undefined) | undefined;
  /** The network policy each machine has, as JSON. */
  private readonly policies = new Map<string, string>();

  constructor({ records, hosts, settings, rules }: Parts) {
    this.records = records;
    this.hosts = hosts;
    this.settings = settings;
    this.rules = rules;
    hosts.onSettle((host) => this.compare(host));
    hosts.news.on("machine.state", (host, state) => this.heard(host, state));
    hosts.news.on("machine.progress", (host, news) =>
      this.progressed(host, news),
    );
    hosts.news.on("machine.closing_soon", (host, news) => {
      const row = this.current(host, news);
      if (!row) return;
      const at = host.ourTime(news.closesAt);
      records.setLive(row.id, { closingSoon: { reason: news.reason, at } });
    });
    hosts.news.on("lost", (host) => {
      for (const row of records.openOn(host.id)) {
        records.note(row, { what: "lost", at: now() });
        records.publish(row);
      }
    });
    hosts.news.on("settled", (host) => {
      for (const row of records.openOn(host.id)) {
        records.endNotes(row, "lost", now());
        records.publish(row);
      }
    });
    rules.onChange(() => {
      for (const row of records.open()) void this.pushPolicy(row);
    });
  }

  /** Says which file a machine will need first. */
  bringFiles(find: (row: MachineRow) => EarlyFile | undefined): void {
    this.fileFor = find;
  }

  private hostOf({ hostId }: MachineRow): RemoteHost | undefined {
    return hostId === null ? undefined : this.hosts.find(hostId);
  }

  /** The machine some news is about, when it is not about an old copy. */
  private current(
    host: RemoteHost,
    { machine, run }: { machine: string; run: number },
  ): MachineRow | null {
    const row = this.records.find(machine);
    const fits =
      row?.hostId === host.id && row.run === run && row.endedAt === null;
    return fits ? row : null;
  }

  private progressed(
    host: RemoteHost,
    { machine, run, ...progress }: HostEventData<"machine.progress">,
  ) {
    const row = this.current(host, { machine, run });
    if (row) this.records.setProgress(row, progress);
  }

  // What hosts say

  private heard(host: RemoteHost, state: MachineState) {
    if (this.compared.get(host.id) === host.connection) {
      return this.take(host, state);
    }
    // What happened while the host was away is in the list and comes first.
    const { connection } = host;
    let early = this.early.get(host.id);
    if (early?.connection !== connection) early = { connection, states: [] };
    early.states.push(state);
    this.early.set(host.id, early);
  }

  private take(host: RemoteHost, state: MachineState) {
    const row = this.records.find(state.machine);
    if (row?.hostId !== host.id || row.endedAt !== null) {
      // Nobody waits for it, like when its test was deleted.
      if (state.state !== "closing" && state.state !== "closed") {
        void this.drop(host, state.machine);
      }
      return;
    }
    // A host can have a line of its own.
    if (state.state === "queued") return this.wait(row, state);
    if (state.run < row.run) return;
    const over = state.run === row.run && row.state.state === "closed";
    if (over || this.records.knows(state)) return;
    this.enter(row, { ...state, at: host.ourTime(state.at) }, state.at);
  }

  /** Puts a machine into a new state. */
  private enter(
    row: MachineRow,
    state: MachineState,
    hostAt: string | null = null,
  ): MachineRow {
    const { records } = this;
    const at = later(state.at, row.state.at);
    const newRun = state.run > row.run;
    const change: Partial<MachineRow> = {
      run: state.run,
      state: { ...state, at },
    };
    const closed = state.state === "closed";
    if (newRun) Object.assign(change, { closesAt: null, failure: null });
    switch (state.state) {
      case "failed": {
        const { step, code, message, details } = state;
        change.failure = { step, code, message, ...(details && { details }) };
        break;
      }
      case "ready":
      case "opened":
      case "no_window":
      case "unverified":
        change.failure = null;
        if (newRun || row.closesAt === null) {
          change.closesAt = secondsAfter(at, row.lifetimeSeconds);
        }
        break;
      case "closed":
        if (!this.wiping.has(row.id)) change.endedAt = at;
    }
    const next = atomic(records.db, () => {
      records.endNotes(row, "state", at);
      records.note(
        { ...row, run: state.run },
        {
          what: "state",
          at,
          endedAt: closed ? at : null,
          state: { ...state, at },
          hostAt,
          message: "message" in state ? state.message : null,
        },
      );
      const live = records.liveOf(row.id);
      const ending = closed || state.state === "closing";
      if (live.progress || (live.closingSoon && (ending || newRun))) {
        records.setLive(row.id, {
          progress: null,
          closingSoon: ending || newRun ? null : live.closingSoon,
        });
      }
      return records.update(row, change);
    });
    if (next.endedAt !== null) this.policies.delete(row.id);
    else if (state.state === "failed" && !state.usable) void this.shut(next);
    else if (state.state === "ready") void this.pushPolicy(next);
    return next;
  }

  /** Compares what the server knows with a host that just connected. */
  private async compare(host: RemoteHost) {
    const { records } = this;
    const { connection } = host;
    const { machines } = await host.request("machine.list", {});
    if (host.connection !== connection) return;
    const there = new Set<string>();
    for (const { states } of machines) {
      const [first] = states;
      if (!first) continue;
      const row = records.find(first.machine);
      if (row?.hostId !== host.id || row.endedAt !== null) {
        if (states.at(-1)?.state !== "closed") {
          void this.drop(host, first.machine);
        }
        continue;
      }
      there.add(row.id);
      for (const state of states) {
        if (state.machine === row.id) this.take(host, state);
      }
    }
    this.compared.set(host.id, connection);
    const early = this.early.get(host.id);
    this.early.delete(host.id);
    for (const state of early?.connection === connection ? early.states : []) {
      there.add(state.machine);
      this.take(host, state);
    }

    for (const row of records.openOn(host.id)) {
      if (there.has(row.id)) {
        const broken = row.state.state === "failed" && !row.state.usable;
        if (row.closeAsked || broken) void this.shut(row);
        else void this.pushPolicy(row);
      } else if (this.opening.has(row.id)) {
        // The answer to that request tells more.
      } else if (row.state.state === "queued" && !row.closeAsked) {
        // The host never got it.
        records.update(row, { hostId: null });
      } else {
        this.gone(row);
      }
    }
  }

  /** Ends machines of a host that this server does not have any more. */
  endForgotten(): void {
    for (const row of this.records.open()) {
      if (row.hostId === null || this.hosts.find(row.hostId)) continue;
      this.gone(row, "Its host is not part of this server any more");
    }
  }

  /** Ends a machine that is not on its host any more. */
  private gone(row: MachineRow, message = "Its host came back without it") {
    const { state } = row.state;
    const expected =
      row.closeAsked ||
      state === "closing" ||
      state === "closed" ||
      state === "queued";
    if (!expected) {
      const at = now();
      this.records.note(row, { what: "missing", at, endedAt: at, message });
      row = this.records.update(row, {
        failure: { step: "running", code: "missing", message },
      });
    }
    this.finish(row);
  }

  private finish(row: MachineRow) {
    this.wiping.delete(row.id);
    if (row.state.state === "closed") {
      this.records.update(row, { endedAt: now() });
      this.policies.delete(row.id);
    } else {
      this.enter(row, {
        state: "closed",
        machine: row.id,
        run: row.run,
        at: now(),
      });
    }
  }

  // What the server asks

  /**
   * Opens a waiting machine on a host. Gives false when the host had no room
   * after all, then the machine still waits.
   */
  async open(row: MachineRow, host: RemoteHost): Promise<boolean> {
    const { records } = this;
    const policy = this.rules.policyFor(row.network, row.about?.app?.id);
    const test = records.findTest(row.testId);
    if (!test) return true;
    this.opening.add(row.id);
    this.policies.set(row.id, JSON.stringify(policy));
    // Kept, so a result still has it when the host or the system is gone.
    const built = host
      .toJSON()
      .systems.find(({ id }) => id === row.systemId)?.builtAt;
    records.update(row, {
      hostId: host.id,
      about: {
        ...withAccess(row, policy),
        app: row.about?.app ?? null,
        hostName: host.name,
        systemBuiltAt: built ? host.ourTime(built) : null,
      },
    });
    const file = this.fileFor?.({ ...row, hostId: host.id });
    let problem: Problem | undefined;
    try {
      await host.request("machine.open", {
        machine: row.id,
        system: row.systemId,
        size: { cpus: row.cpus, memoryMb: row.memoryMb },
        display: DISPLAY,
        network: policy,
        limits: {
          lifetimeSeconds: row.lifetimeSeconds,
          idleSeconds: this.idleSeconds(test.setup),
        },
        record: test.setup.record && this.settings.get("results.record"),
        timeZone: test.setup.timeZone,
        locale: test.setup.locale,
        ...(file && { file }),
      });
    } catch (error) {
      if (!(error instanceof Problem)) throw error;
      problem = error;
    } finally {
      this.opening.delete(row.id);
    }
    const after = records.find(row.id);
    if (!after || after.endedAt !== null) return true;
    if (!problem) {
      const { mode, conditions } = row.network;
      // So the video of a machine shows why something does not load.
      if (mode === "off" || Object.values(conditions).some(Boolean)) {
        this.noteNetwork(after, row.network, null);
      }
      if (after.closeAsked) void this.shut(after);
      return true;
    }
    // Once the host is back, its list tells if the machine is there.
    if (problem.code === "host_lost") return true;
    if (after.state.state !== "queued") return true;
    if (after.closeAsked) {
      this.finish(after);
      return true;
    }
    if (problem.code === "no_room") {
      records.update(after, { hostId: null });
      return false;
    }
    this.enter(after, {
      state: "failed",
      machine: row.id,
      run: row.run,
      at: now(),
      step: "starting",
      ...problem.body,
      usable: false,
    });
    return true;
  }

  /** Says why a machine waits. */
  wait(
    row: MachineRow,
    {
      place,
      reason,
      message,
    }: { place: number; reason: string; message: string },
  ): void {
    const { records } = this;
    if (row.state.state !== "queued") return;
    const same = row.state.place === place && row.state.reason === reason;
    if (same && row.state.message === message) return;
    const state = { ...row.state, place, reason, message };
    const next = records.update(row, { state });
    const noted = records.db
      .select({ id: timeline.id })
      .from(timeline)
      .where(and(eq(timeline.machineId, row.id), eq(timeline.what, "state")))
      .get();
    if (!noted) {
      records.note(next, { what: "state", at: state.at, state, message });
    }
  }

  private idleSeconds(setup: { idleSeconds?: number } | undefined): number {
    const server = this.settings.get("machines.idleMinutes") * 60;
    return Math.min(server, setup?.idleSeconds ?? server);
  }

  /**
   * The host of a machine that can do things right now. The screen is there
   * a moment before that, while it still starts.
   */
  usable(row: MachineRow, alsoStarting = false): RemoteHost {
    const host = this.hostOf(row);
    const { state } = row.state;
    const starts = state === "starting" && !alsoStarting;
    if (row.endedAt !== null) {
      throw new Problem("not_ready", "This machine is closed");
    }
    if (host && !host.settled) {
      throw new Problem("host_lost", "The host of this machine is lost");
    }
    const broken = row.state.state === "failed" && !row.state.usable;
    if (
      !host ||
      broken ||
      row.closeAsked ||
      this.wiping.has(row.id) ||
      starts ||
      ["queued", "closing", "closed"].includes(state)
    ) {
      throw new Problem("not_ready", "This machine is not ready");
    }
    return host;
  }

  /** Starts or stops the recording of a machine. */
  async record(row: MachineRow, on: boolean): Promise<void> {
    if (on && !this.settings.get("results.record")) {
      throw new Problem("forbidden", "Recording is turned off on this server");
    }
    const host = this.usable(row);
    await host.request("machine.record", { machine: row.id, on });
  }

  /** Throws away everything on a machine and starts it again. */
  async wipe(row: MachineRow, byId: string): Promise<MachineRow> {
    const { records } = this;
    const host = this.usable(row);
    this.wiping.add(row.id);
    records.note(row, { what: "wipe", at: now(), byId });
    let failure: string | undefined;
    try {
      await host.request(
        "machine.wipe",
        { machine: row.id },
        { timeoutMs: WIPE_MS },
      );
    } catch (error) {
      failure = error instanceof Problem ? error.message : "It did not work";
      const after = records.find(row.id);
      const half = after?.endedAt === null && after.state.state === "closed";
      const lost = error instanceof Problem && error.code === "host_lost";
      if (half && !lost) this.finish(after);
      throw error;
    } finally {
      this.wiping.delete(row.id);
      records.endNotes(row, "wipe", now(), failure);
    }
    const after = records.find(row.id) ?? row;
    // It is usable again only now, so say so once more.
    records.publish(after);
    return after;
  }

  /** Closes a machine. One on a lost host is closed when the host is back. */
  /** `byId` is null for somebody without an account. */
  close(row: MachineRow, byId: string | null): MachineRow {
    if (row.endedAt !== null) return row;
    if (!row.closeAsked) {
      const at = now();
      this.records.note(row, { what: "close", at, endedAt: at, byId });
      row = this.records.update(row, { closeAsked: true });
    }
    if (row.hostId === null) this.finish(row);
    else void this.shut(row);
    return this.records.find(row.id) ?? row;
  }

  private async shut(row: MachineRow) {
    const host = this.hostOf(row);
    if (!host?.connected) return;
    const found = await this.drop(host, row.id);
    if (found || this.opening.has(row.id)) return;
    const after = this.records.find(row.id);
    if (after?.endedAt === null) this.finish(after);
  }

  /** Tells a host to close a machine. Gives false when it has none. */
  private async drop(host: RemoteHost, machine: string): Promise<boolean> {
    try {
      await host.request("machine.close", { machine });
      return true;
    } catch (error) {
      const code = error instanceof Problem ? error.code : "internal";
      if (code === "not_found") return false;
      // It closes already, or its list tells what is left.
      if (code !== "not_ready" && code !== "host_lost") {
        log.warn("a machine did not close", { host: host.id, machine, error });
      }
      return true;
    }
  }

  /** Lets a machine stay open for this long from now on. */
  async extend(
    row: MachineRow,
    seconds: number,
    byId: string,
  ): Promise<MachineRow> {
    const { records } = this;
    const host = this.usable(row);
    await host.request("machine.limits", {
      machine: row.id,
      limits: {
        lifetimeSeconds: seconds,
        idleSeconds: this.idleSeconds(records.findTest(row.testId)?.setup),
      },
    });
    const at = now();
    records.note(row, { what: "extend", at, endedAt: at, byId });
    records.setLive(row.id, { closingSoon: null });
    return records.update(row, {
      closesAt: secondsAfter(at, seconds),
      lifetimeSeconds: seconds,
    });
  }

  async setNetwork(
    row: MachineRow,
    network: Machine["network"],
    byId: string,
  ): Promise<MachineRow> {
    const host = this.usable(row);
    const policy = this.rules.policyFor(network, row.about?.app?.id);
    const { conditions } = policy;
    await host.request("machine.network", {
      machine: row.id,
      policy,
      conditions,
    });
    this.policies.set(row.id, JSON.stringify(policy));
    this.noteNetwork(row, network, byId);
    return this.records.update(row, {
      network,
      about: withAccess(row, policy),
    });
  }

  /**
   * The same for every machine of a test. One that still waits for room opens
   * with it. Throws when one of them did not take it, after trying the others.
   */
  async setNetworkOfAll(
    rows: MachineRow[],
    network: Machine["network"],
    byId: string,
  ): Promise<void> {
    let failed: unknown;
    for (const { id } of rows) {
      // The one before took a while.
      const row = this.records.find(id);
      if (!row || row.endedAt !== null) continue;
      if (row.hostId === null || this.opening.has(row.id)) {
        this.noteNetwork(row, network, byId);
        this.records.update(row, { network });
        continue;
      }
      try {
        await this.setNetwork(row, network, byId);
      } catch (error) {
        failed ??= error;
      }
    }
    if (failed !== undefined) throw failed;
  }

  private noteNetwork(
    row: MachineRow,
    network: Machine["network"],
    byId: string | null,
  ): void {
    const at = now();
    this.records.note(row, {
      what: "network",
      at,
      endedAt: at,
      byId,
      message: networkMessage(network),
    });
  }

  /** Gives a machine the rules of now, if it has others. */
  private async pushPolicy(row: MachineRow) {
    const host = this.hostOf(row);
    // Without one it gets them with the request to open or the next list.
    if (!host?.connected || this.opening.has(row.id)) return;
    const policy = this.rules.policyFor(row.network, row.about?.app?.id);
    const text = JSON.stringify(policy);
    if (this.policies.get(row.id) === text) return;
    this.policies.set(row.id, text);
    try {
      await host.request("machine.network", { machine: row.id, policy });
      const now = this.records.find(row.id);
      const about = now && withAccess(now, policy);
      if (now && about !== now.about) this.records.update(now, { about });
    } catch (error) {
      // It is tried again when the machine is ready.
      if (this.policies.get(row.id) === text) this.policies.delete(row.id);
      const code = error instanceof Problem ? error.code : "internal";
      if (code === "not_ready" || code === "not_found") return;
      log.warn("a machine did not get its network rules", {
        machine: row.id,
        error,
      });
    }
  }

  /** Somebody did something, so it does not close for being idle. */
  used(id: string): void {
    if (this.records.liveOf(id).closingSoon?.reason === "idle") {
      this.records.setLive(id, { closingSoon: null });
    }
  }

  /**
   * Ends what is left on a host that will be removed. `close` also closes what
   * runs there. A host that does not listen closes them when its time without
   * a server is up.
   */
  leaveHost(host: RemoteHost, close: boolean): void {
    const rows = this.records.openOn(host.id);
    if (host.connected && rows.length > 0 && !close) {
      throw new Problem(
        "conflict",
        "This host still has open machines. Close them first",
      );
    }
    for (const row of rows) {
      if (host.connected) void this.drop(host, row.id);
      this.gone(row, "Its host was removed");
    }
  }
}
