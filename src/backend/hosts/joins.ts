import { createHash } from "node:crypto";
import { and, asc, eq, gt, isNull, lt } from "drizzle-orm";
import type { HostJoin } from "../../types/api.ts";
import { hashToken, newId, newToken } from "../crypto/tokens.ts";
import { atomic, type Db } from "../db/database.ts";
import { Problem } from "../http/errors.ts";
import type { HostRegistry } from "./registry.ts";
import type { RemoteHost } from "./remote-host.ts";
import { hostJoins } from "./tables.ts";

const JOIN_MS = 60 * 60_000;
/** How long a used or old code still gets an answer that explains it. */
const REMEMBER_MS = 7 * 24 * 60 * 60_000;

const now = () => new Date().toISOString();

/** Codes that let one new host in, once. */
export class HostJoins {
  private readonly db: Db;
  private readonly hosts: HostRegistry;

  constructor(db: Db, hosts: HostRegistry) {
    this.db = db;
    this.hosts = hosts;
  }

  /** The code is only given here, the database has its hash. */
  create(name: string, server: string): HostJoin & { code: string } {
    const code = newToken();
    const at = Date.now();
    const join = {
      id: newId("h"),
      name,
      server,
      createdAt: new Date(at).toISOString(),
      expiresAt: new Date(at + JOIN_MS).toISOString(),
    };
    this.db
      .insert(hostJoins)
      .values({ ...join, codeHash: hashToken(code) })
      .run();
    return { ...join, code };
  }

  /** Those that still can be used, oldest first. */
  list(): HostJoin[] {
    return this.db
      .select()
      .from(hostJoins)
      .where(and(isNull(hostJoins.usedAt), gt(hostJoins.expiresAt, now())))
      .orderBy(asc(hostJoins.createdAt), asc(hostJoins.id))
      .all();
  }

  /** Makes a code useless before somebody used it. */
  cancel(id: string): HostJoin {
    const row = this.db
      .delete(hostJoins)
      .where(and(eq(hostJoins.id, id), isNull(hostJoins.usedAt)))
      .returning()
      .get();
    if (!row) throw new Problem("not_found", "There is no such join code");
    return row;
  }

  /**
   * Lets a host in. The same host may ask again, when the answer to its first
   * try got lost on the way. `isNew` is false then.
   */
  use(
    code: string,
    publicKey: string,
    joinedFrom: string,
  ): { host: RemoteHost; isNew: boolean } {
    return atomic(this.db, () => {
      const row = this.db
        .select()
        .from(hostJoins)
        .where(eq(hostJoins.codeHash, hashToken(code)))
        .get();
      if (!row) {
        throw new Problem("join_refused", "This join code is not valid");
      }
      const { id, name, usedAt, expiresAt } = row;
      if (usedAt !== null) {
        const host = this.hosts.find(id);
        if (host && this.hosts.publicKeyOf(id) === publicKey) {
          return { host, isNew: false };
        }
        throw new Problem(
          "join_refused",
          "This join code was used already. Look at the list of hosts if that was you",
        );
      }
      if (expiresAt <= now()) {
        throw new Problem("join_refused", "This join code is too old");
      }
      this.db
        .update(hostJoins)
        .set({ usedAt: now() })
        .where(eq(hostJoins.id, id))
        .run();
      const host = this.hosts.add({ id, name, publicKey, joinedFrom });
      return { host, isNew: true };
    });
  }

  /** The host a code was made for, to write down who tried it again. */
  hostOf(code: string): { id: string; name: string } | undefined {
    return this.db
      .select({ id: hostJoins.id, name: hostJoins.name })
      .from(hostJoins)
      .where(eq(hostJoins.codeHash, hashToken(code)))
      .get();
  }

  clean(): void {
    const old = new Date(Date.now() - REMEMBER_MS).toISOString();
    this.db.delete(hostJoins).where(lt(hostJoins.expiresAt, old)).run();
  }
}

/** How a certificate is written down, like in openssl without the colons. */
export const fingerprintOf = (certificate: Buffer) =>
  createHash("sha256").update(certificate).digest("hex");
