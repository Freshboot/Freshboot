import { lookup } from "node:dns/promises";
import fs from "node:fs";
import { networkInterfaces } from "node:os";
import { isIP } from "node:net";
import type { NetworkPolicy } from "../../types/network.ts";
import type { SettingsChange } from "../../types/settings.ts";
import type { Machine } from "../../types/tests.ts";
import { AddressList, plainAddress } from "../http/addresses.ts";
import { Problem } from "../http/errors.ts";
import { log } from "../log.ts";
import type { Settings } from "../settings/settings.ts";

/**
 * Ranges nobody can allow. A host refuses a policy with one of them, so they
 * must not get into the settings. go/internal/netwall/rules.go has the same.
 */
const never = [
  "127.0.0.0/8",
  "0.0.0.0/8",
  "169.254.0.0/16",
  "224.0.0.0/4",
  "240.0.0.0/4",
  "168.63.129.16/32",
  "10.213.77.0/24",
  "::1/128",
  "fe80::/10",
  "ff00::/8",
  "::ffff:0:0/96",
  "::ffff:0:0:0/96",
  "64:ff9b::/96",
  "64:ff9b:1::/48",
  "2002::/16",
  "2001::/23",
  "2001:db8::/32",
  "3fff::/20",
].map((range) => ({
  bits: Number(range.split("/")[1]),
  list: new AddressList([range]),
}));

/** Says if an address or range is in one that nobody can allow. */
function isNever(entry: string): boolean {
  const [address = "", bits] = entry.split("/");
  const length = Number(bits ?? (isIP(address) === 4 ? 32 : 128));
  return never.some((range) => length >= range.bits && range.list.has(address));
}

function assertAddress(entry: string): void {
  const [, bits] = entry.split("/");
  try {
    new AddressList([entry]);
    // Go does not read 08 as 8.
    if (bits !== undefined && String(Number(bits)) !== bits) throw new Error();
  } catch {
    throw new Problem("bad_request", `${entry} is not an address or a range`);
  }
}

/** Checks what an admin wants to save about networks. */
export function assertNetworkSettings(change: SettingsChange): void {
  for (const entry of change["network.block"] ?? []) assertAddress(entry);
  for (const entry of change["links.allow"] ?? []) assertAddress(entry);
  for (const { address: entry } of change["network.allow"] ?? []) {
    assertAddress(entry);
    if (isNever(entry)) {
      throw new Problem("bad_request", `${entry} can't be allowed`);
    }
  }
}

/** The addresses of this computer, or of the container it is in. */
function ownAddresses(): string[] {
  return Object.values(networkInterfaces())
    .flatMap((addresses) => addresses ?? [])
    .filter(({ internal, scopeid }) => !internal && !scopeid)
    .map(({ address }) => address);
}

/** The gateways in the table of routes that Linux shows. */
export function readGateways(routes: string): string[] {
  return routes
    .split("\n")
    .map((line) => line.trim().split(/\s+/))
    .filter(([, target, gateway]) => target === "00000000" && gateway)
    .map(([, , gateway = ""]) =>
      [...Buffer.from(gateway, "hex")].reverse().join("."),
    )
    .filter((address) => isIP(address) && address !== "0.0.0.0");
}

/**
 * In a container the gateway is the computer under it. Everywhere else it is
 * the router, which is none of our business.
 */
function computerAddresses(): string[] {
  const inContainer = ["/.dockerenv", "/run/.containerenv"].some((file) =>
    fs.existsSync(file),
  );
  if (!inContainer) return [];
  try {
    return readGateways(fs.readFileSync("/proc/net/route", "utf8"));
  } catch {
    return [];
  }
}

/** The address in "203.0.113.5:8400" or "[2a00::1]:8400", null for a name. */
function addressIn(host: string | undefined): string | null {
  if (host === undefined || !URL.canParse(`http://${host}`)) return null;
  const name = new URL(`http://${host}`).hostname.replace(/^\[|\]$/g, "");
  return isIP(name) ? plainAddress(name) : null;
}

const MAX_BLOCK = 200;

const REFRESH_MS = 60_000;
const LOOKUP_MS = 3000;

/** Decides what machines may reach. The hosts enforce it. */
export class NetworkRules {
  private readonly settings: Settings;
  private readonly listeners: (() => void)[] = [];
  private readonly timer: NodeJS.Timeout;
  /** Where the public address of this server leads. */
  private publicAddresses: string[] = [];
  private last = "";

  constructor(settings: Settings) {
    this.settings = settings;
    this.last = this.shared();
    this.timer = setInterval(() => void this.refresh(), REFRESH_MS).unref();
  }

  /** The addresses of this server, as far as it knows them. */
  own(): string[] {
    return [...ownAddresses(), ...computerAddresses(), ...this.publicAddresses];
  }

  /**
   * Blocks the address an admin opened this server by. In a container that is
   * the only way to learn the address of the computer under it. Gives the new
   * setting when there is one.
   */
  openedBy(host: string | undefined): SettingsChange | null {
    const address = addressIn(host);
    if (address === null || isNever(address)) return null;
    const block = this.settings.get("network.block");
    const known = [...this.own(), ...block].includes(address);
    if (known || block.length >= MAX_BLOCK) return null;
    const change = { "network.block": [...block, address] };
    this.settings.change(change);
    void this.refresh();
    return change;
  }

  /** Calls it when machines that are open need new rules. */
  onChange(listener: () => void): void {
    this.listeners.push(listener);
  }

  /** The addresses no machine may reach. */
  private blocked(): string[] {
    const block = [...this.own(), ...this.settings.get("network.block")];
    return [...new Set(block)].sort();
  }

  /** All that can change the rules of a machine. */
  private shared(): string {
    return JSON.stringify([this.settings.get("network.allow"), this.blocked()]);
  }

  /** The rules of a machine that tests this app, or no app. */
  policyFor(network: Machine["network"], app?: string): NetworkPolicy {
    const allow = this.settings
      .get("network.allow")
      .filter((entry) => entry.app === undefined || entry.app === app)
      .map(({ address, ports }) => ({ address, ports }));
    return { ...network, allow, block: this.blocked() };
  }

  /** Looks up the addresses again. Call it after a change of the settings. */
  async refresh(): Promise<void> {
    const url = this.settings.get("server.publicUrl");
    if (url === null) {
      this.publicAddresses = [];
    } else {
      const name = new URL(url).hostname.replace(/^\[|\]$/g, "");
      try {
        const timeout = new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error("no answer")), LOOKUP_MS).unref(),
        );
        const found = await Promise.race([
          lookup(name, { all: true }),
          timeout,
        ]);
        this.publicAddresses = found.map(({ address }) => address);
      } catch (error) {
        // The old ones stay blocked until there is an answer.
        log.warn("the public address could not be looked up", { name, error });
      }
    }
    const now = this.shared();
    if (now === this.last) return;
    this.last = now;
    for (const listener of this.listeners) listener();
  }

  close(): void {
    clearInterval(this.timer);
  }
}
