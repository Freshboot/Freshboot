import type { HostRegistry } from "../hosts/registry.ts";
import type { RemoteHost } from "../hosts/remote-host.ts";
import type { Users } from "../users/users.ts";
import type { Settings } from "../settings/settings.ts";
import type { Machines } from "./machines.ts";
import type { Records } from "./records.ts";
import type { MachineRow } from "./tables.ts";
import { limitsFor } from "../auth/limits.ts";

/** How long a host is left alone after it said that it has no room. */
const FULL_MS = 10_000;
/** This part of the memory is not for machines, but at least so much. */
const SPARE_PART = 0.1;
const SPARE_MB = 1024;

interface Parts {
  records: Records;
  machines: Machines;
  hosts: HostRegistry;
  settings: Settings;
  users: Users;
}

interface Load {
  host: RemoteHost;
  machines: number;
  memoryMb: number;
  /** An older machine waits for this host, so no younger one may take it. */
  taken: boolean;
}

/** Whether a host could run it if nothing else ran there. */
function fitsEmpty({ host }: Load, row: MachineRow): boolean {
  const total = host.toJSON().facts?.memoryMb ?? 0;
  return row.memoryMb <= total - Math.max(SPARE_MB, total * SPARE_PART);
}

function fitsNow(load: Load, row: MachineRow): boolean {
  const { maxMachines } = load.host.toJSON();
  return (
    (maxMachines === null || load.machines < maxMachines) &&
    fitsEmpty(load, { ...row, memoryMb: row.memoryMb + load.memoryMb })
  );
}

/** Why a host somebody chose can't open a machine of a system. */
function whyNot(host: RemoteHost): string {
  const { name, state, enabled } = host.toJSON();
  if (!enabled) return `${name} is turned off`;
  if (state !== "connected") return `${name} is not connected`;
  return `${name} is not ready for this system`;
}

/**
 * Gives waiting machines a host: those of people first and the oldest first,
 * then those of tests that opened by themselves.
 */
export class Queue {
  private readonly parts: Parts;
  private readonly fullUntil = new Map<string, number>();
  private planned = false;
  private closed = false;

  constructor(parts: Parts) {
    this.parts = parts;
    const { records, hosts } = parts;
    records.news.on("changed", (row) => {
      if (row.endedAt !== null || row.hostId === null) this.look();
    });
    hosts.news.on("changed", () => this.look());
    hosts.news.on("settled", () => this.look());
  }

  /** Looks soon. Many calls in a row are one look. */
  look(): void {
    if (this.planned || this.closed) return;
    this.planned = true;
    setImmediate(() => {
      this.planned = false;
      if (!this.closed) this.place();
    });
  }

  /** Opens every machine that has room now, and tells the others why not. */
  place(): void {
    const { records, machines, hosts, settings } = this.parts;
    const rows = records.open();
    const unplaced = rows.filter((row) => row.hostId === null);
    if (unplaced.length === 0) return;
    const auto = new Map(
      unplaced.map(({ testId }) => [
        testId,
        Number(records.findTest(testId)?.auto ?? false),
      ]),
    );
    const waiting = unplaced.sort(
      (a, b) => auto.get(a.testId)! - auto.get(b.testId)!,
    );

    const loads = new Map<string, Load>();
    for (const host of hosts.list()) {
      if (!host.settled || !host.toJSON().enabled) continue;
      loads.set(host.id, { host, machines: 0, memoryMb: 0, taken: false });
    }
    const owners = new Map<string, string | null>();
    const ownerOf = ({ testId }: MachineRow) => {
      const known = owners.get(testId);
      if (known !== undefined) return known;
      const owner = records.findTest(testId)?.ownerId ?? null;
      owners.set(testId, owner);
      return owner;
    };
    const perPerson = new Map<string | null, number>();
    let total = 0;
    const count = (row: MachineRow, load: Load | undefined) => {
      total += 1;
      const owner = ownerOf(row);
      perPerson.set(owner, (perPerson.get(owner) ?? 0) + 1);
      if (!load) return;
      load.machines += 1;
      load.memoryMb += row.memoryMb;
    };
    for (const row of rows) {
      if (row.hostId !== null) count(row, loads.get(row.hostId));
    }

    let place = 0;
    for (const row of waiting) {
      const wait = (reason: string, message: string) =>
        machines.wait(row, { place: ++place, reason, message });
      const owner = ownerOf(row);
      const most = this.perPerson(owner);
      if (total >= settings.get("machines.total")) {
        wait("total_limit", `The server already has ${total} open machines`);
        continue;
      }
      if (owner !== null && (perPerson.get(owner) ?? 0) >= most) {
        wait("person_limit", `One person can have ${most} open machines`);
        continue;
      }
      // One that was removed meanwhile does not hold the machine back.
      const chosen = hosts.find(records.findTest(row.testId)?.setup.host ?? "");
      const able = [...loads.values()].filter(
        ({ host }) =>
          (!chosen || host === chosen) &&
          host
            .toJSON()
            .systems.some(
              ({ id, state }) => id === row.systemId && state === "ready",
            ),
      );
      if (able.length === 0) {
        wait(
          "no_host",
          chosen ? whyNot(chosen) : "No host with this system is connected",
        );
        continue;
      }
      const large = able.filter((load) => fitsEmpty(load, row));
      if (large.length === 0) {
        wait(
          "no_room",
          chosen
            ? `${chosen.name} has too little memory for a machine of this size`
            : "No host has enough memory for a machine of this size",
        );
        continue;
      }
      const best = large
        .filter((load) => !load.taken && !this.isFull(load.host))
        .filter((load) => fitsNow(load, row))
        .sort((a, b) => a.machines - b.machines)[0];
      if (!best) {
        for (const load of large) load.taken = true;
        wait(
          "no_room",
          chosen
            ? `${chosen.name} is full`
            : "Every host with this system is full",
        );
        continue;
      }
      count(row, best);
      void this.open(row, best.host);
    }
  }

  /** Every machine of a person counts, so it goes by the role they have now. */
  private perPerson(owner: string | null): number {
    const { users, settings } = this.parts;
    const role = (owner === null ? null : users.find(owner)?.role) ?? "viewer";
    return limitsFor(role, settings).perPerson;
  }

  private async open(row: MachineRow, host: RemoteHost) {
    if (await this.parts.machines.open(row, host)) return;
    this.fullUntil.set(host.id, Date.now() + FULL_MS);
    setTimeout(() => this.look(), FULL_MS + 10).unref();
    this.look();
  }

  private isFull({ id }: RemoteHost): boolean {
    return (this.fullUntil.get(id) ?? 0) > Date.now();
  }

  close(): void {
    this.closed = true;
  }
}
