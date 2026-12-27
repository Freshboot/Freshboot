import { and, desc, eq } from "drizzle-orm";
import type { ApiKey, NewApiKey } from "../../types/accounts.ts";
import { hashToken, newId, newToken } from "../crypto/tokens.ts";
import type { Db } from "../db/database.ts";
import { AddressList, type Client } from "../http/addresses.ts";
import { Problem } from "../http/errors.ts";
import { users, type UserRow } from "../users/tables.ts";
import { lowerRole } from "./permissions.ts";
import { apiKeys } from "./tables.ts";

export const KEY_PREFIX = "fbk_";
const USED_MS = 60_000;
/** Enough for every script, and a stolen session can't fill the disk. */
const MAX_KEYS = 100;

/** What a key gives: its account, with the role the key has. */
export interface UsedKey {
  id: string;
  user: UserRow;
}

/** API keys. The database only has a hash of each one. */
export class ApiKeys {
  private readonly db: Db;
  private readonly ended: () => void;

  /** `ended` is called when a key is gone. */
  constructor(db: Db, ended: () => void) {
    this.db = db;
    this.ended = ended;
  }

  create(owner: { id: string; role: ApiKey["role"] }, input: NewApiKey) {
    if (lowerRole(input.role, owner.role) !== input.role) {
      throw new Problem("forbidden", "A key can't have more than your role");
    }
    if (input.expiresAt && Date.parse(input.expiresAt) <= Date.now()) {
      throw new Problem("bad_request", "The key would already be expired");
    }
    try {
      new AddressList(input.addresses);
    } catch (error) {
      throw new Problem("bad_request", (error as Error).message);
    }
    if (this.list(owner.id).length >= MAX_KEYS) {
      throw new Problem("conflict", `You already have ${MAX_KEYS} keys`);
    }
    const secret = KEY_PREFIX + newToken();
    const key = this.db
      .insert(apiKeys)
      .values({
        ...input,
        expiresAt: input.expiresAt && new Date(input.expiresAt).toISOString(),
        id: newId("k"),
        userId: owner.id,
        tokenHash: hashToken(secret),
        createdAt: new Date().toISOString(),
      })
      .returning()
      .get();
    return { key, secret };
  }

  /** The key with this secret, when it still counts and may come from there. */
  use(secret: string, client: Client): UsedKey | null {
    const found = this.load(eq(apiKeys.tokenHash, hashToken(secret)));
    if (!found) return null;
    const { key, user } = found;
    if (
      key.addresses.length > 0 &&
      !new AddressList(key.addresses).has(client.address)
    ) {
      return null;
    }
    if (
      Date.now() - Date.parse(key.lastUsedAt ?? key.createdAt) > USED_MS ||
      !key.lastUsedAt
    ) {
      this.db
        .update(apiKeys)
        .set({ lastUsedAt: new Date().toISOString() })
        .where(eq(apiKeys.id, key.id))
        .run();
    }
    return { id: key.id, user };
  }

  /** The account of a key with the role of the key, or null when it is over. */
  userOf(id: string): UserRow | null {
    return this.load(eq(apiKeys.id, id))?.user ?? null;
  }

  private load(where: ReturnType<typeof eq>) {
    const row = this.db
      .select({ key: apiKeys, user: users })
      .from(apiKeys)
      .innerJoin(users, eq(users.id, apiKeys.userId))
      .where(where)
      .get();
    if (!row || row.user.disabled) return null;
    const { key, user } = row;
    if (key.expiresAt && Date.parse(key.expiresAt) <= Date.now()) return null;
    // The owner may have lost a role since the key was made.
    return { key, user: { ...user, role: lowerRole(key.role, user.role) } };
  }

  /** Newest first. Expired ones stay in the list until they are deleted. */
  list(userId: string): ApiKey[] {
    return this.db
      .select()
      .from(apiKeys)
      .where(eq(apiKeys.userId, userId))
      .orderBy(desc(apiKeys.createdAt), desc(apiKeys.id))
      .all();
  }

  /** Deletes a key and says which one it was. Without a user it may be anyone's. */
  remove(id: string, userId?: string): ApiKey {
    const key = this.db
      .delete(apiKeys)
      .where(
        and(
          eq(apiKeys.id, id),
          userId === undefined ? undefined : eq(apiKeys.userId, userId),
        ),
      )
      .returning()
      .get();
    if (!key) throw new Problem("not_found", "There is no such key");
    this.ended();
    return key;
  }
}
