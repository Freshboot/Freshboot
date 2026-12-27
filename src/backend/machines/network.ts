import { lookup } from "node:dns/promises";
import { networkInterfaces } from "node:os";
import { isIP } from "node:net";
import type { NetworkPolicy } from "../../types/network.ts";
import type { SettingsChange } from "../../types/settings.ts";
import type { Machine } from "../../types/tests.ts";
import { AddressList } from "../http/addresses.ts";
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
    const [address = "", bits] = entry.split("/");
    const length = Number(bits ?? (isIP(address) === 4 ? 32 : 128));
    if (
      never.some((range) => length >= range.bits && range.list.has(address))
    ) {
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
    this.last = JSON.stringify(this.shared());
    this.timer = setInterval(() => void this.refresh(), REFRESH_MS).unref();
  }

  /** The addresses of this server, as far as it knows them. */
  own(): string[] {
    return [...ownAddresses(), ...this.publicAddresses];
  }

  /** Calls it when machines that are open need new rules. */
  onChange(listener: () => void): void {
    this.listeners.push(listener);
  }

  /** The part that is the same for every machine. */
  private shared(): Pick<NetworkPolicy, "allow" | "block"> {
    const block = [
      ...ownAddresses(),
      ...this.publicAddresses,
      ...this.settings.get("network.block"),
    ];
    return {
      allow: this.settings.get("network.allow"),
      block: [...new Set(block)].sort(),
    };
  }

  policyFor(network: Machine["network"]): NetworkPolicy {
    return { ...network, ...this.shared() };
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
    const now = JSON.stringify(this.shared());
    if (now === this.last) return;
    this.last = now;
    for (const listener of this.listeners) listener();
  }

  close(): void {
    clearInterval(this.timer);
  }
}
