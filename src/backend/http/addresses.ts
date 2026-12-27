import type { IncomingMessage } from "node:http";
import { BlockList, isIP } from "node:net";

/** The parts of an IPv6 address as eight numbers. */
function groupsOf(address: string): number[] {
  // The URL parser writes every spelling the same way.
  const [head = "", tail] = new URL(`http://[${address}]`).hostname
    .slice(1, -1)
    .split("::");
  const read = (text: string) =>
    text ? text.split(":").map((group) => parseInt(group, 16)) : [];
  const [before, after] = [read(head), read(tail ?? "")];
  const zeros = Array<number>(8 - before.length - after.length).fill(0);
  return [...before, ...zeros, ...after];
}

/** One spelling per address: no zone, and IPv4 also when it came inside IPv6. */
export function plainAddress(address: string): string {
  const bare = address.split("%")[0] ?? "";
  if (isIP(bare) !== 6) return bare;
  const groups = groupsOf(bare);
  const mapped =
    groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff;
  if (!mapped) return bare.toLowerCase();
  const [high = 0, low = 0] = groups.slice(6);
  return [high >> 8, high & 255, low >> 8, low & 255].join(".");
}

/**
 * What a limit counts a caller by. An IPv6 user has a whole /64 to pick
 * addresses from, so that counts as one.
 */
export function networkOf(address: string): string {
  if (isIP(address) !== 6) return address;
  const start = groupsOf(address).slice(0, 4);
  return `${start.map((group) => group.toString(16)).join(":")}::/64`;
}

/** A list of addresses and ranges like 10.0.0.0/8. */
export class AddressList {
  private readonly list = new BlockList();

  constructor(entries: string[]) {
    for (const entry of entries) {
      const [address = "", prefix] = entry.trim().split("/");
      const family = isIP(address);
      const bits = family === 4 ? 32 : 128;
      const length = prefix === undefined ? bits : Number(prefix);
      if (
        !family ||
        address.includes("%") ||
        entry.split("/").length > 2 ||
        !/^\d*$/.test(prefix ?? "") ||
        prefix === "" ||
        length > bits
      ) {
        throw new Error(`${entry} is not an address or a range`);
      }
      this.list.addSubnet(address, length, family === 4 ? "ipv4" : "ipv6");
    }
  }

  has(address: string): boolean {
    const family = isIP(address);
    return (
      family !== 0 && this.list.check(address, family === 4 ? "ipv4" : "ipv6")
    );
  }
}

/** Where a request comes from. */
export interface Client {
  address: string;
  /** The browser talks HTTPS, to us or to a proxy we trust. */
  https: boolean;
  /** The host name and port the browser asked for. */
  host: string | undefined;
}

const values = (header: string | string[] | undefined) =>
  [header ?? []]
    .flat()
    .join(",")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);

/** Reads where a request comes from. Only a trusted proxy may say it. */
export function readClient(
  { socket, headers }: IncomingMessage,
  proxies: AddressList,
): Client {
  let address = plainAddress(socket.remoteAddress ?? "");
  if (!proxies.has(address)) {
    return { address, https: false, host: headers.host };
  }
  // Each proxy adds the one it got the request from at the end.
  const chain = values(headers["x-forwarded-for"]);
  while (proxies.has(address)) {
    const before = plainAddress(chain.pop() ?? "");
    if (!isIP(before)) break;
    address = before;
  }
  return {
    address,
    https: values(headers["x-forwarded-proto"])[0] === "https",
    host: values(headers["x-forwarded-host"])[0] ?? headers.host,
  };
}
