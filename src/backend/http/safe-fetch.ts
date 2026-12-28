/**
 * The one way the server fetches what a person typed. A server that fetches
 * links is a way into its own network, so every address is checked and the
 * connection goes to the very address that was checked, on every redirect.
 */
import { lookup } from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import { isIP, type LookupFunction } from "node:net";
import { AddressList, plainAddress } from "./addresses.ts";
import { Problem } from "./errors.ts";

/** Never reachable, also when an admin allows it. */
const never = new AddressList([
  "0.0.0.0/8",
  "169.254.0.0/16",
  "224.0.0.0/4",
  "240.0.0.0/4",
  "168.63.129.16/32",
  "::/128",
  "fe80::/10",
  "ff00::/8",
  // Ways to write an IPv4 address inside IPv6.
  "64:ff9b::/96",
  "64:ff9b:1::/48",
  "2002::/16",
  "2001::/32",
]);

/** Not the public internet. An admin can allow them. */
const privateRanges = new AddressList([
  "10.0.0.0/8",
  "100.64.0.0/10",
  "127.0.0.0/8",
  "172.16.0.0/12",
  "192.0.0.0/24",
  "192.0.2.0/24",
  "192.88.99.0/24",
  "192.168.0.0/16",
  "198.18.0.0/15",
  "198.51.100.0/24",
  "203.0.113.0/24",
  "::1/128",
  "100::/64",
  "2001::/23",
  "2001:db8::/32",
  "3fff::/20",
  "5f00::/16",
  "fc00::/7",
  "fec0::/10",
]);

/** Only this part of IPv6 is handed out as public addresses. */
const publicIPv6 = new AddressList(["2000::/3"]);

export interface FetchRules {
  /** Addresses and ranges an admin allows, like an own Gitea. */
  allow: string[];
  /** Addresses of this server. Only an entry for one of them opens it. */
  own: string[];
  resolve?: (host: string) => Promise<{ address: string }[]>;
}

/** Only for the refusals that an entry in the allow list lifts. */
const CAN_ALLOW = ". An admin can allow it in the settings";

/** Says why an address may not be fetched, or null when it may. */
export function refusalOf(address: string, rules: FetchRules): string | null {
  const plain = plainAddress(address);
  const family = isIP(plain);
  if (family === 0) return "it has no address that can be checked";
  if (never.has(plain)) return "it leads to an address that is never fetched";
  const allowed = new AddressList(rules.allow);
  if (rules.own.some((own) => plainAddress(own) === plain)) {
    const exact = rules.allow.some((entry) => plainAddress(entry) === plain);
    return exact ? null : `it leads to this server${CAN_ALLOW}`;
  }
  if (allowed.has(plain)) return null;
  const isPrivate =
    privateRanges.has(plain) || (family === 6 && !publicIPv6.has(plain));
  return isPrivate ? `it leads to a private address${CAN_ALLOW}` : null;
}

const bare = (host: string) => host.replace(/^\[|\]$/g, "");

/** Looks up a name and checks every address it has. */
async function addressOf(host: string, rules: FetchRules) {
  const name = bare(host);
  let found: { address: string }[];
  if (isIP(name)) {
    found = [{ address: name }];
  } else {
    const resolve =
      rules.resolve ?? ((value: string) => lookup(value, { all: true }));
    try {
      found = await resolve(name);
    } catch {
      found = [];
    }
    if (found.length === 0) {
      throw new Problem("bad_request", `There is no server called ${name}`);
    }
  }
  for (const { address } of found) {
    const why = refusalOf(address, rules);
    if (why) {
      throw new Problem("forbidden", `${name} is not fetched: ${why}`);
    }
  }
  return found[0]?.address ?? name;
}

/** Reads a link the way a person writes it. Without a scheme it is https. */
export function readLink(text: string): URL {
  const full = /^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`;
  let url: URL;
  try {
    url = new URL(full);
  } catch {
    throw new Problem("bad_request", "That is not a link");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Problem("bad_request", "Only http and https links work");
  }
  if (url.username || url.password) {
    throw new Problem(
      "bad_request",
      "Links with a password in them don't work",
    );
  }
  url.hash = "";
  return url;
}

/** Reads the link of an app, where owner/name is a repo on GitHub. */
export const readAppLink = (text: string) =>
  readLink(
    /^[a-z0-9-]{1,39}\/[\w.-]{1,100}$/i.test(text)
      ? `https://github.com/${text}`
      : text,
  );

export interface Fetched {
  /** Where the answer came from, after all redirects. */
  url: URL;
  status: number;
  headers: http.IncomingHttpHeaders;
  body: http.IncomingMessage;
}

export interface FetchOptions extends FetchRules {
  headers?: Record<string, string>;
  /** Ends the whole thing, also while the body arrives. */
  signal?: AbortSignal;
}

const MAX_REDIRECTS = 5;
/** Nothing from the other side for this long ends the request. */
const IDLE_MS = 60_000;

function once(
  url: URL,
  address: string,
  headers: Record<string, string>,
  signal: AbortSignal | undefined,
  body?: string,
  method = body === undefined ? "GET" : "POST",
): Promise<http.IncomingMessage> {
  // Whatever Node asks, it gets the address that was checked.
  const pinned: LookupFunction = (_, options, done) => {
    const family = isIP(address);
    if (options.all) done(null, [{ address, family }]);
    else done(null, address, family);
  };
  const { promise, resolve, reject } =
    Promise.withResolvers<http.IncomingMessage>();
  const request = (url.protocol === "https:" ? https : http).request(
    url,
    {
      method,
      lookup: pinned,
      agent: false,
      headers,
      signal,
    },
    resolve,
  );
  request.setTimeout(IDLE_MS, () =>
    request.destroy(new Error("nothing arrived for a long time")),
  );
  request.on("error", reject);
  request.end(body);
  return promise;
}

/**
 * GET with redirects. The caller reads the body and limits its size. Headers
 * with secrets are not sent on to another server.
 */
export async function safeFetch(
  start: URL,
  options: FetchOptions,
): Promise<Fetched> {
  let url = start;
  let headers: Record<string, string> = {
    "User-Agent": "Freshboot",
    Accept: "*/*",
    "Accept-Encoding": "identity",
    ...options.headers,
  };
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const address = await addressOf(url.hostname, options);
    let answer: http.IncomingMessage;
    try {
      answer = await once(url, address, headers, options.signal);
    } catch (error) {
      throw new Problem(
        "bad_request",
        `${url.host} could not be reached: ${(error as Error).message}`,
      );
    }
    const status = answer.statusCode ?? 0;
    const { location } = answer.headers;
    if (![301, 302, 303, 307, 308].includes(status) || !location) {
      return { url, status, headers: answer.headers, body: answer };
    }
    answer.destroy();
    let next: URL;
    try {
      next = readLink(new URL(location, url).href);
    } catch {
      throw new Problem("bad_request", `${url.host} redirects to nowhere`);
    }
    if (next.origin !== url.origin) {
      const { Authorization: _, Cookie: __, ...rest } = headers;
      headers = rest;
    }
    url = next;
  }
  throw new Problem("bad_request", "The link redirects too often");
}

/**
 * One request, checked like every fetch. Redirects are not followed. The
 * caller reads the body and limits its size.
 */
export async function safeRequest(
  url: URL,
  {
    method,
    headers,
    body,
    signal,
  }: {
    method: string;
    headers: Record<string, string>;
    body?: string;
    signal: AbortSignal;
  },
  rules: FetchRules,
): Promise<http.IncomingMessage> {
  const address = await addressOf(url.hostname, rules);
  const all = { "User-Agent": "Freshboot", ...headers };
  try {
    return await once(url, address, all, signal, body, method);
  } catch (error) {
    throw new Problem(
      "bad_request",
      `${url.host} could not be reached: ${(error as Error).message}`,
    );
  }
}

/** POST for webhooks. Gives the status. */
export async function safeSend(
  url: URL,
  content: { body: string; headers: Record<string, string> },
  rules: FetchRules,
): Promise<number> {
  const signal = AbortSignal.timeout(15_000);
  const answer = await safeRequest(
    url,
    { ...content, method: "POST", signal },
    rules,
  );
  answer.destroy();
  return answer.statusCode ?? 0;
}
