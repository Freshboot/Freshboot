import type { IncomingMessage } from "node:http";
import { sameSecret } from "../crypto/tokens.ts";
import { BUILTIN_HOST, type HostRegistry } from "../hosts/registry.ts";
import type { HostSessions } from "../hosts/sessions.ts";
import {
  readClient,
  type AddressList,
  type Client,
} from "../http/addresses.ts";
import { Problem } from "../http/errors.ts";
import type { Settings } from "../settings/settings.ts";
import type { UserRow } from "../users/tables.ts";
import type { Users } from "../users/users.ts";
import type { Shares } from "../share/shares.ts";
import { readGuestCookie, readSessionCookie } from "./cookie.ts";
import { KEY_PREFIX, type ApiKeys } from "./keys.ts";
import type { Caller } from "./permissions.ts";
import type { Sessions } from "./sessions.ts";

/** What HTTP routes and sockets ask about every request. */
export interface Gate {
  client(request: IncomingMessage): Client;
  /** Throws when another website made the browser send this. */
  assertOwnPage(request: IncomingMessage): void;
  identify(request: IncomingMessage): Caller;
  /**
   * The guest of one shared link, or nobody. Only routes for guests ask this,
   * so the cookie of a link opens nothing else.
   */
  identifyGuest(request: IncomingMessage, share: string): Caller;
  /**
   * Calls `ended` once when a caller loses the access it had, for things that
   * stay open. Gives a function that stops watching.
   */
  watch(caller: Caller, ended: () => void): () => void;
  /** Call it after a change that can take access away. */
  lookAgain(): void;
  close(): void;
}

interface Parts {
  hostToken: string;
  hosts: HostRegistry;
  hostSessions: HostSessions;
  proxies: AddressList;
  settings: Settings;
  users: Users;
  sessions: Sessions;
  keys: ApiKeys;
  /** Made later than the gate, since links depend on tests. */
  shares: () => Pick<Shares, "useGuest" | "guestCounts">;
  /** The account of everyone who is not signed in, in development mode. */
  devUserId: string | null;
}

type Via = Extract<Caller, { kind: "user" }>["via"];

const asCaller = ({ id, username, role }: UserRow, via: Via): Caller => ({
  kind: "user",
  id,
  name: username,
  role,
  via,
});

/** Ends on its own time are noticed this late, all others at once. */
const LOOK_AGAIN_MS = 15_000;

export class MainGate implements Gate {
  private readonly parts: Parts;
  private readonly watched = new Set<{ caller: Caller; ended: () => void }>();
  private readonly timer: NodeJS.Timeout;

  constructor(parts: Parts) {
    this.parts = parts;
    this.timer = setInterval(() => this.lookAgain(), LOOK_AGAIN_MS).unref();
  }

  client(request: IncomingMessage): Client {
    return readClient(request, this.parts.proxies);
  }

  assertOwnPage(request: IncomingMessage): void {
    const { origin, "sec-fetch-site": site } = request.headers;
    // Scripts and hosts send neither, and they have no cookie to misuse.
    if (site === "same-origin") return;
    if (origin === undefined && (site === undefined || site === "none")) return;
    const { host } = this.client(request);
    const own =
      origin !== undefined &&
      URL.canParse(origin) &&
      (new URL(origin).host === host ||
        origin === this.parts.settings.get("server.publicUrl"));
    if (!own) {
      throw new Problem("forbidden", "Another website may not do this");
    }
  }

  identify(request: IncomingMessage): Caller {
    const { hostToken, hosts, hostSessions, keys, sessions, users, devUserId } =
      this.parts;
    const { authorization } = request.headers;
    // A wrong token never falls back to a cookie.
    if (authorization !== undefined) {
      const token = /^Bearer (\S+)$/i.exec(authorization)?.[1] ?? "";
      if (sameSecret(token, hostToken) && hosts.find(BUILTIN_HOST)) {
        return { kind: "host", hostId: BUILTIN_HOST };
      }
      if (token.startsWith(KEY_PREFIX)) {
        const key = keys.use(token, this.client(request));
        return key
          ? asCaller(key.user, { type: "key", id: key.id })
          : { kind: "nobody" };
      }
      const hostId = hostSessions.find(token);
      return hostId ? { kind: "host", hostId } : { kind: "nobody" };
    }
    const client = this.client(request);
    const cookie = readSessionCookie(request, client);
    const session = cookie && sessions.use(cookie, client);
    if (session) {
      return asCaller(session.user, { type: "session", id: session.id });
    }
    const dev = devUserId === null ? undefined : users.find(devUserId);
    return dev ? asCaller(dev, { type: "dev" }) : { kind: "nobody" };
  }

  identifyGuest(request: IncomingMessage, share: string): Caller {
    const cookie = readGuestCookie(request, this.client(request), share);
    const guest = cookie && this.parts.shares().useGuest(share, cookie);
    return guest || { kind: "nobody" };
  }

  watch(caller: Caller, ended: () => void): () => void {
    const entry = { caller, ended };
    this.watched.add(entry);
    return () => this.watched.delete(entry);
  }

  lookAgain(): void {
    for (const entry of [...this.watched]) {
      if (this.stillCounts(entry.caller)) continue;
      this.watched.delete(entry);
      entry.ended();
    }
  }

  private stillCounts(caller: Caller): boolean {
    const { hosts, sessions, keys } = this.parts;
    if (caller.kind === "host") return hosts.find(caller.hostId) !== undefined;
    if (caller.kind === "guest") return this.parts.shares().guestCounts(caller);
    if (caller.kind !== "user") return true;
    const { via } = caller;
    if (via.type === "dev") return true;
    const user = (via.type === "session" ? sessions : keys).userOf(via.id);
    // With another role it has to come back, then the new rights count.
    return user?.role === caller.role;
  }

  close(): void {
    clearInterval(this.timer);
  }
}
