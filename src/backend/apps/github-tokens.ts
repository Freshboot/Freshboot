/** The GitHub token of a person, for private repos and higher limits. */
import { eq } from "drizzle-orm";
import type { Vault } from "../crypto/vault.ts";
import type { Db } from "../db/database.ts";
import { githubTokens } from "./tables.ts";

export class GithubTokens {
  private readonly db: Db;
  private readonly vault: Vault;

  constructor(db: Db, vault: Vault) {
    this.db = db;
    this.vault = vault;
  }

  of(userId: string | null): string | null {
    if (userId === null) return null;
    const row = this.db
      .select()
      .from(githubTokens)
      .where(eq(githubTokens.userId, userId))
      .get();
    return row ? this.vault.open(`github-token:${userId}`, row.sealed) : null;
  }

  set(userId: string, token: string | null): void {
    if (token === null) {
      this.db.delete(githubTokens).where(eq(githubTokens.userId, userId)).run();
      return;
    }
    const sealed = this.vault.seal(`github-token:${userId}`, token);
    this.db
      .insert(githubTokens)
      .values({ userId, sealed })
      .onConflictDoUpdate({ target: githubTokens.userId, set: { sealed } })
      .run();
  }
}
