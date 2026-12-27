import type { Role, User } from "../../types/accounts.ts";
import type { Actor, AuditLog } from "../audit/audit.ts";
import { atomic, type Db } from "../db/database.ts";
import { networkOf, type Client } from "../http/addresses.ts";
import { Problem } from "../http/errors.ts";
import { toUser, type Users } from "../users/users.ts";
import type { Settings } from "../settings/settings.ts";
import { self } from "./arrivals.ts";
import type { OneTimeLinks } from "./links.ts";
import {
  assertGoodPassword,
  hashPassword,
  verifyPassword,
} from "./passwords.ts";
import type { Sessions } from "./sessions.ts";
import { Waits } from "./waits.ts";

interface Parts {
  db: Db;
  settings: Settings;
  users: Users;
  sessions: Sessions;
  links: OneTimeLinks;
  audit: AuditLog;
}

interface Account {
  username: string;
  email: string | null;
  password: string;
}

const target = ({ id, username }: { id: string; username: string }) => ({
  type: "account",
  id,
  name: username,
});

/** Everything with a password: making accounts, signing in, new passwords. */
export class SignInDesk {
  private readonly parts: Parts;
  private readonly byAccount = new Waits({
    free: 5,
    firstMs: 5000,
    // Short, because anyone can make somebody else wait.
    maxMs: 60_000,
  });
  private readonly byNetwork = new Waits({
    free: 20,
    firstMs: 10_000,
    maxMs: 15 * 60_000,
  });

  constructor(parts: Parts) {
    this.parts = parts;
  }

  /** Whether they work. The command that turns them on works at once. */
  passwords(): boolean {
    const { settings } = this.parts;
    return (
      settings.get("auth.passwords") || settings.reload().get("auth.passwords")
    );
  }

  private assertPasswords() {
    if (!this.passwords()) {
      throw new Problem(
        "forbidden",
        "Passwords are turned off on this server. Use single sign on",
      );
    }
  }

  /** Makes the first account, which is an admin. */
  async setup(input: Account, client: Client): Promise<User> {
    const { db, users } = this.parts;
    const assertFirst = () => {
      if (!users.isEmpty()) {
        throw new Problem("conflict", "Freshboot is already set up");
      }
    };
    assertFirst();
    const passwordHash = await this.newHash(input.password, input.username);
    return atomic(db, () => {
      assertFirst();
      return this.create({ ...input, role: "admin", passwordHash }, client);
    });
  }

  async acceptInvite(
    input: Account & { token: string },
    client: Client,
  ): Promise<User> {
    const { db, links } = this.parts;
    const read = () => {
      this.assertPasswords();
      const link = links.check(input.token);
      if (link.kind === "invite") return link.role;
      throw new Problem("link_not_valid", "This link is not an invite");
    };
    read();
    const passwordHash = await this.newHash(input.password, input.username);
    return atomic(db, () => {
      const role = read();
      links.use(input.token);
      return this.create({ ...input, role, passwordHash }, client);
    });
  }

  /** An admin adds an account by hand. */
  async addUser(
    { password, ...input }: Account & { role: Role },
    actor: Actor,
  ): Promise<User> {
    this.assertPasswords();
    const passwordHash = await this.newHash(password, input.username);
    return atomic(this.parts.db, () => {
      const user = this.parts.users.create({ ...input, passwordHash });
      this.parts.audit.write(actor, {
        action: "account.created",
        target: target(user),
        details: { role: user.role },
      });
      return user;
    });
  }

  private create(
    {
      username,
      email,
      role,
      passwordHash,
    }: Omit<Account, "password"> & {
      role: Role;
      passwordHash: string;
    },
    client: Client,
  ): User {
    const user = this.parts.users.create({
      username,
      email,
      role,
      passwordHash,
    });
    this.parts.audit.write(self(user, client), {
      action: "account.created",
      target: target(user),
      details: { role },
    });
    return user;
  }

  /** Checks a name and a password. A wrong one always looks the same. */
  async signIn(
    username: string,
    password: string,
    client: Client,
  ): Promise<User> {
    const { users, audit } = this.parts;
    this.assertPasswords();
    const name = username.trim();
    const row = await this.guarded(name, client, async () => {
      const id = users.findByName(name)?.id;
      const good = await verifyPassword(
        password,
        id === undefined ? null : users.get(id).passwordHash,
      );
      // Read again, a lot can happen while the password is checked.
      const user = id === undefined ? undefined : users.find(id);
      if (good && user && !user.disabled) return user;
      audit.write(
        { caller: { kind: "nobody" }, client },
        {
          action: "session.started",
          // Not what was typed: people type passwords into the wrong field.
          ...(user && { target: target(user) }),
          ok: false,
        },
      );
      return null;
    });
    if (!row) {
      throw new Problem("unauthorized", "The name or the password is wrong");
    }
    return toUser(row);
  }

  async changePassword(
    userId: string,
    { current, password }: { current: string; password: string },
    actor: Actor & { client: Client },
  ): Promise<void> {
    const { users, audit } = this.parts;
    const user = users.get(userId);
    const written = {
      action: "account.password_changed",
      target: target(user),
    } as const;
    const good = await this.guarded(user.username, actor.client, async () =>
      (await verifyPassword(current, user.passwordHash)) ? true : null,
    );
    if (!good) {
      audit.write(actor, { ...written, ok: false });
      throw new Problem("wrong_password", "The current password is wrong");
    }
    this.savePassword(userId, await this.newHash(password, user.username), () =>
      audit.write(actor, written),
    );
  }

  /**
   * Asks for the password once more, so a stolen session can't make a way back
   * in. Accounts that have none, or can't use it, are not asked.
   */
  async confirm(
    userId: string,
    password: string | undefined,
    { client }: { client: Client },
  ): Promise<void> {
    const { users } = this.parts;
    const { username, passwordHash } = users.get(userId);
    if (passwordHash === null || !this.passwords()) return;
    if (password === undefined) {
      throw new Problem("password_needed", "Type your password too");
    }
    const good = await this.guarded(username, client, async () =>
      (await verifyPassword(password, passwordHash)) ? true : null,
    );
    if (!good) throw new Problem("wrong_password", "The password is wrong");
  }

  /** Sets a new password with a link an admin made. It ends every session. */
  async resetPassword(
    token: string,
    password: string,
    client: Client,
  ): Promise<void> {
    const { users, links, sessions, audit } = this.parts;
    const read = () => {
      const { userId } = links.check(token);
      if (userId) return users.get(userId);
      throw new Problem("link_not_valid", "This link is not for a password");
    };
    const { username } = read();
    const hash = await this.newHash(password, username);
    const user = toUser(read());
    this.savePassword(user.id, hash, () => {
      links.use(token);
      audit.write(self(user, client), {
        action: "account.password_reset",
        target: target(user),
      });
    });
    sessions.endAll(user.id);
    this.byAccount.clear(username.toLowerCase());
  }

  private savePassword(userId: string, hash: string, also: () => void) {
    atomic(this.parts.db, () => {
      also();
      this.parts.users.setPassword(userId, hash);
      // An old link must not undo the new password.
      this.parts.links.forget(userId);
    });
  }

  private newHash(password: string, username: string): Promise<string> {
    assertGoodPassword(password, username);
    return hashPassword(password);
  }

  /** Counts tries for an account and a network. Null is a failed one. */
  private async guarded<T>(
    username: string,
    client: Client,
    check: () => Promise<T | null>,
  ): Promise<T | null> {
    const [account, network] = [
      username.toLowerCase(),
      networkOf(client.address),
    ];
    this.byNetwork.take(network);
    this.byAccount.take(account);
    const result = await check();
    if (result !== null) {
      this.byAccount.clear(account);
      this.byNetwork.giveBack(network);
    }
    return result;
  }
}
