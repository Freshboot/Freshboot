import type { IncomingMessage } from "node:http";
import type { Response } from "express";
import type { Client } from "../http/addresses.ts";

const SESSION = "freshboot_session";
/** One for each shared link, so several can be open in one browser. */
const guest = (share: string) => `freshboot_guest_${share}`;

/**
 * With HTTPS the name has a prefix that makes browsers refuse it from anywhere
 * else. Without HTTPS browsers don't take such a cookie at all.
 */
const nameFor = (name: string, { https }: Client) =>
  https ? `__Host-${name}` : name;

const options = (client: Client) =>
  ({
    httpOnly: true,
    sameSite: "lax",
    secure: client.https,
    path: "/",
  }) as const;

function read(
  name: string,
  { headers }: IncomingMessage,
  client: Client,
): string | undefined {
  const start = `${nameFor(name, client)}=`;
  return headers.cookie
    ?.split(";")
    .map((pair) => pair.trim())
    .find((pair) => pair.startsWith(start))
    ?.slice(start.length);
}

export const readSessionCookie = (request: IncomingMessage, client: Client) =>
  read(SESSION, request, client);

export function setSessionCookie(
  res: Response,
  client: Client,
  token: string,
  maxAgeMs: number,
): void {
  const name = nameFor(SESSION, client);
  res.cookie(name, token, { ...options(client), maxAge: maxAgeMs });
}

export function clearSessionCookie(res: Response, client: Client): void {
  res.clearCookie(nameFor(SESSION, client), options(client));
}

export const readGuestCookie = (
  request: IncomingMessage,
  client: Client,
  share: string,
) => read(guest(share), request, client);

export function setGuestCookie(
  res: Response,
  client: Client,
  share: string,
  token: string,
  expiresAt: string,
): void {
  res.cookie(nameFor(guest(share), client), token, {
    ...options(client),
    sameSite: "strict",
    expires: new Date(expiresAt),
  });
}
