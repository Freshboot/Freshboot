import { createPublicKey, verify } from "node:crypto";
import { hashToken, newToken } from "../crypto/tokens.ts";
import { Problem } from "../http/errors.ts";
import type { HostRegistry } from "./registry.ts";

const CHALLENGE_MS = 60_000;
/** A host renews its session when half of this is over. */
const SESSION_MS = 60 * 60_000;
/** More open challenges or sessions than this only come from an attack. */
const MOST = 10_000;

/** Things that end by themselves, by the hash of their secret. */
class ShortLived<T> {
  private readonly all = new Map<string, { value: T; until: number }>();
  private readonly lastsMs: number;

  constructor(lastsMs: number) {
    this.lastsMs = lastsMs;
  }

  add(value: T): { secret: string; until: number } {
    const now = Date.now();
    // The oldest come first, and all last equally long.
    for (const [key, { until }] of this.all) {
      if (this.all.size < MOST && until > now) break;
      this.all.delete(key);
    }
    const secret = newToken();
    const until = now + this.lastsMs;
    this.all.set(hashToken(secret), { value, until });
    return { secret, until };
  }

  get(secret: string): T | undefined {
    const found = this.all.get(hashToken(secret));
    return found && found.until > Date.now() ? found.value : undefined;
  }

  take(secret: string): T | undefined {
    const value = this.get(secret);
    this.all.delete(hashToken(secret));
    return value;
  }
}

/** What a host signs. The start makes it useless for anything else. */
export const signedText = (host: string, challenge: string) =>
  `freshboot host v1\n${host}\n${challenge}`;

/**
 * How extra hosts show who they are: each signs a new challenge with its own
 * key and gets a token for the next hour. The tokens are only in memory, so
 * nothing the server stores can act as a host.
 */
export class HostSessions {
  private readonly hosts: HostRegistry;
  private readonly challenges = new ShortLived<string>(CHALLENGE_MS);
  private readonly sessions = new ShortLived<string>(SESSION_MS);

  constructor(hosts: HostRegistry) {
    this.hosts = hosts;
  }

  /** Something to sign, also for a host that is not there, so nobody learns it. */
  challenge(host: string): string {
    return this.challenges.add(host).secret;
  }

  start(host: string, challenge: string, signature: string) {
    const asked = this.challenges.take(challenge);
    const key = this.hosts.publicKeyOf(host);
    const fits =
      asked === host &&
      key !== null &&
      verify(
        null,
        Buffer.from(signedText(host, challenge)),
        createPublicKey({
          key: { kty: "OKP", crv: "Ed25519", x: key },
          format: "jwk",
        }),
        Buffer.from(signature, "base64url"),
      );
    if (!fits) {
      throw new Problem(
        "unauthorized",
        "This server does not know this host. It may have been removed",
      );
    }
    const { secret, until } = this.sessions.add(host);
    return { token: secret, expiresAt: new Date(until).toISOString() };
  }

  /** The host with this token, unless it was removed meanwhile. */
  find(token: string): string | undefined {
    const host = this.sessions.get(token);
    return host !== undefined && this.hosts.find(host) ? host : undefined;
  }
}
