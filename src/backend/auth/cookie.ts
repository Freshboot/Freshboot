import type { IncomingMessage } from "node:http";
import type { Response } from "express";
import type { Client } from "../http/addresses.ts";

/**
 * With HTTPS the name has a prefix that makes browsers refuse it from anywhere
 * else. Without HTTPS browsers don't take such a cookie at all.
 */
const nameFor = ({ https }: Client) =>
  https ? "__Host-freshboot_session" : "freshboot_session";

const options = (client: Client) =>
  ({
    httpOnly: true,
    sameSite: "lax",
    secure: client.https,
    path: "/",
  }) as const;

export function readSessionCookie(
  { headers }: IncomingMessage,
  client: Client,
): string | undefined {
  const start = `${nameFor(client)}=`;
  return headers.cookie
    ?.split(";")
    .map((pair) => pair.trim())
    .find((pair) => pair.startsWith(start))
    ?.slice(start.length);
}

export function setSessionCookie(
  res: Response,
  client: Client,
  token: string,
  maxAgeMs: number,
): void {
  res.cookie(nameFor(client), token, { ...options(client), maxAge: maxAgeMs });
}

export function clearSessionCookie(res: Response, client: Client): void {
  res.clearCookie(nameFor(client), options(client));
}
