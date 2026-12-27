import {
  randomNonce,
  randomPKCECodeVerifier,
  randomState,
  type Configuration,
} from "openid-client";
import { and, asc, count, eq, isNotNull, ne } from "drizzle-orm";
import type { User } from "../../types/accounts.ts";
import type {
  SsoAccount,
  SsoProblem,
  SsoProvider,
  SsoProviderInput,
  SsoTest,
} from "../../types/sso.ts";
import type { AuditLog } from "../audit/audit.ts";
import { self } from "../auth/arrivals.ts";
import type { Vault } from "../crypto/vault.ts";
import { atomic, type Db } from "../db/database.ts";
import type { Client as From } from "../http/addresses.ts";
import { Problem } from "../http/errors.ts";
import type { Settings } from "../settings/settings.ts";
import { users as userTable } from "../users/tables.ts";
import { toUser, type Users } from "../users/users.ts";
import { emailOf, nameOf, roleOf, usernameOf } from "./claims.ts";
import {
  addressToSignIn,
  claimsFor,
  connect,
  describe,
  isAboutTime,
  testClient,
} from "./client.ts";
import { ssoAccounts, ssoProviders, type SsoProviderRow } from "./tables.ts";

interface Parts {
  db: Db;
  users: Users;
  vault: Vault;
  settings: Settings;
  audit: AuditLog;
  /** Called when somebody may have another role now. */
  changed: () => void;
}

/** What the browser carries, sealed, while it is at the provider. */
interface Trip {
  provider: string;
  redirect: string;
  state: string;
  nonce: string;
  verifier: string;
  /** Set when somebody signed in adds this way to their account. */
  link: string | null;
  until: number;
}

export const TRIP_MS = 10 * 60_000;
/** What a provider says about itself is asked again after this long. */
const FRESH_MS = 60 * 60_000;
const MAX_PROVIDERS = 20;

/** Why it did not work: a word for the page and details for the audit log. */
export class SsoFailure extends Error {
  readonly problem: SsoProblem;
  /** The account it is about, when it is known. */
  readonly user: User | undefined;

  constructor(problem: SsoProblem, details = "", user?: User) {
    super(details);
    this.problem = problem;
    this.user = user;
  }
}

const context = (id: string) => `sso-client:${id}`;

const redirectAddress = (base: string, id: string) =>
  `${base}/api/v1/auth/sso/${id}/callback`;

/** Signing in at another server with OpenID Connect. */
export class SingleSignOn {
  private readonly parts: Parts;
  private readonly known = new Map<
    string,
    { row: string; at: number; config: Configuration }
  >();
  /** Trips that came back, so each counts once. The value is when it ends. */
  private readonly done = new Map<string, number>();

  constructor(parts: Parts) {
    this.parts = parts;
  }

  // Providers.

  /** What people can pick on the sign in page. */
  choices(): { id: string; name: string }[] {
    return this.rows()
      .filter(({ enabled }) => enabled)
      .map(({ id, name }) => ({ id, name }));
  }

  private rows(): SsoProviderRow[] {
    return this.parts.db
      .select()
      .from(ssoProviders)
      .orderBy(asc(ssoProviders.createdAt), asc(ssoProviders.id))
      .all();
  }

  private find(id: string): SsoProviderRow | undefined {
    return this.parts.db
      .select()
      .from(ssoProviders)
      .where(eq(ssoProviders.id, id))
      .get();
  }

  private get(id: string): SsoProviderRow {
    const row = this.find(id);
    if (!row) throw new Problem("not_found", "There is no such provider");
    return row;
  }

  isOn(id: string): boolean {
    return this.find(id)?.enabled === true;
  }

  list(base: string): SsoProvider[] {
    return this.rows().map((row) => this.view(row, base));
  }

  private view(
    { clientSecret, ...row }: SsoProviderRow,
    base: string,
  ): SsoProvider {
    return {
      ...row,
      hasSecret: clientSecret !== null,
      redirectAddress: redirectAddress(base, row.id),
      accounts: this.accountsAt(row.id),
    };
  }

  private accountsAt(providerId: string): number {
    const row = this.parts.db
      .select({ n: count() })
      .from(ssoAccounts)
      .where(eq(ssoAccounts.providerId, providerId))
      .get();
    return row?.n ?? 0;
  }

  /** Makes a provider or changes it. */
  save(id: string, input: SsoProviderInput, base: string): SsoProvider {
    const { db } = this.parts;
    const before = this.find(id);
    const secret = this.secretFor(id, input);
    const { clientSecret: _, ...values } = input;
    if (!before && this.rows().length >= MAX_PROVIDERS) {
      throw new Problem("conflict", `${MAX_PROVIDERS} providers are the most`);
    }
    if (before && before.issuer !== input.issuer && this.accountsAt(id) > 0) {
      // The same subject can be somebody else there.
      throw new Problem(
        "conflict",
        "Accounts use this provider, so its address has to stay. Add another provider instead",
      );
    }
    if (before?.enabled && !input.enabled) this.assertWayIn({ provider: id });
    const row = {
      ...values,
      clientSecret:
        secret === null ? null : this.parts.vault.seal(context(id), secret),
    };
    db.insert(ssoProviders)
      .values({ ...row, id, createdAt: new Date().toISOString() })
      .onConflictDoUpdate({ target: ssoProviders.id, set: row })
      .run();
    this.known.delete(id);
    return this.view(this.get(id), base);
  }

  /** The secret to use: a new one, or the one that is saved. */
  private secretFor(id: string, input: SsoProviderInput): string | null {
    if (input.clientSecret !== undefined) return input.clientSecret;
    const row = this.find(id);
    if (!row || row.clientSecret === null) return null;
    if (row.issuer !== input.issuer) {
      // Else a new address would get to see the old secret.
      throw new Problem(
        "bad_request",
        "Type the client secret again for the new address",
      );
    }
    return this.parts.vault.open(context(id), row.clientSecret);
  }

  /** Gives the name. Accounts lose this way to sign in. */
  remove(id: string): string {
    const { name } = this.get(id);
    this.assertWayIn({ provider: id });
    this.parts.db.delete(ssoProviders).where(eq(ssoProviders.id, id)).run();
    this.known.delete(id);
    return name;
  }

  test(id: string, input: SsoProviderInput, base: string): Promise<SsoTest> {
    const { issuer, clientId, scopes } = input;
    return testClient(
      { issuer, clientId, secret: this.secretFor(id, input) },
      { redirect: redirectAddress(base, id), scopes },
    );
  }

  // Passwords can only be off while an admin gets in without one.

  /** Whether an admin signed in this way, leaving some out. */
  adminGetsIn(without: { provider?: string; user?: string } = {}): boolean {
    const row = this.parts.db
      .select({ n: count() })
      .from(ssoAccounts)
      .innerJoin(ssoProviders, eq(ssoProviders.id, ssoAccounts.providerId))
      .innerJoin(userTable, eq(userTable.id, ssoAccounts.userId))
      .where(
        and(
          isNotNull(ssoAccounts.lastSignInAt),
          eq(ssoProviders.enabled, true),
          eq(userTable.role, "admin"),
          eq(userTable.disabled, false),
          ne(ssoProviders.id, without.provider ?? ""),
          ne(userTable.id, without.user ?? ""),
        ),
      )
      .get();
    return (row?.n ?? 0) > 0;
  }

  /** Throws when passwords are off and no admin could sign in after this. */
  assertWayIn(without: { provider?: string; user?: string }): void {
    if (this.parts.settings.get("auth.passwords")) return;
    if (this.adminGetsIn(without)) return;
    throw new Problem(
      "conflict",
      "Passwords are off and no other admin gets in with single sign on. Turn passwords on first",
    );
  }

  // Accounts.

  accountsOf(userId: string): SsoAccount[] {
    return this.parts.db
      .select({
        provider: ssoProviders.id,
        providerName: ssoProviders.name,
        name: ssoAccounts.name,
        linkedAt: ssoAccounts.linkedAt,
        lastSignInAt: ssoAccounts.lastSignInAt,
      })
      .from(ssoAccounts)
      .innerJoin(ssoProviders, eq(ssoProviders.id, ssoAccounts.providerId))
      .where(eq(ssoAccounts.userId, userId))
      .orderBy(asc(ssoAccounts.linkedAt))
      .all();
  }

  /** Takes a way to sign in away from an account. */
  unlink(userId: string, providerId: string): SsoAccount {
    const all = this.accountsOf(userId);
    const found = all.find(({ provider }) => provider === providerId);
    if (!found) throw new Problem("not_found", "This is not linked");
    const { passwordHash, role } = this.parts.users.get(userId);
    if (all.length === 1 && passwordHash === null) {
      throw new Problem(
        "conflict",
        "It is the only way to sign in to this account. An admin can make a link to set a password first",
      );
    }
    if (role === "admin") this.assertWayIn({ user: userId });
    this.parts.db
      .delete(ssoAccounts)
      .where(
        and(
          eq(ssoAccounts.userId, userId),
          eq(ssoAccounts.providerId, providerId),
        ),
      )
      .run();
    return found;
  }

  /** A session began this way. */
  signedIn(providerId: string, userId: string): void {
    this.parts.db
      .update(ssoAccounts)
      .set({ lastSignInAt: new Date().toISOString() })
      .where(
        and(
          eq(ssoAccounts.providerId, providerId),
          eq(ssoAccounts.userId, userId),
        ),
      )
      .run();
  }

  // The way to the provider and back.

  private async configOf(row: SsoProviderRow): Promise<Configuration> {
    const text = JSON.stringify(row);
    const known = this.known.get(row.id);
    if (known?.row === text && Date.now() - known.at < FRESH_MS) {
      return known.config;
    }
    const { id, issuer, clientId, clientSecret } = row;
    const config = await connect({
      issuer,
      clientId,
      secret: clientSecret && this.parts.vault.open(context(id), clientSecret),
    });
    this.known.set(id, { row: text, at: Date.now(), config });
    return config;
  }

  /** Where the browser has to go, and what it has to bring back. */
  async begin(
    id: string,
    base: string,
    link: string | null,
    client: From,
  ): Promise<{ address: string; trip: string }> {
    const row = this.get(id);
    if (!row.enabled) throw new Problem("not_found", "This provider is off");
    const trip: Trip = {
      provider: id,
      redirect: redirectAddress(base, id),
      state: randomState(),
      nonce: randomNonce(),
      verifier: randomPKCECodeVerifier(),
      link,
      until: Date.now() + TRIP_MS,
    };
    let address: URL;
    try {
      const config = await this.configOf(row);
      address = await addressToSignIn(config, { ...trip, scopes: row.scopes });
    } catch (error) {
      this.parts.audit.write(
        { caller: { kind: "nobody" }, client },
        {
          action: "session.started",
          details: { provider: id, problem: describe(error) },
          ok: false,
        },
      );
      throw new Problem(
        "sso_failed",
        `${row.name} can't be reached or is not set up right. An admin finds the reason in the audit log`,
      );
    }
    return {
      address: address.href,
      trip: this.parts.vault.seal("sso", JSON.stringify(trip)),
    };
  }

  /** Opens what the browser brought. Each one counts once. */
  private open(
    sealed: string | undefined,
    id: string,
    search: URLSearchParams,
  ) {
    let trip: Trip;
    try {
      trip = JSON.parse(this.parts.vault.open("sso", sealed ?? ""));
    } catch {
      throw new SsoFailure("expired", "The browser brought no sign in along");
    }
    const now = Date.now();
    for (const [state, until] of this.done) {
      if (until < now) this.done.delete(state);
    }
    if (trip.provider !== id || trip.until < now || this.done.has(trip.state)) {
      throw new SsoFailure("expired", "The sign in is old or was used before");
    }
    // Another website can send the browser here, that must not end the trip.
    if (search.get("state") !== trip.state) {
      throw new SsoFailure("expired", "The state is not the one we sent");
    }
    this.done.set(trip.state, trip.until);
    return trip;
  }

  /**
   * Finds out who came back. `signedIn` is the account of this browser, for
   * adding this way to it.
   */
  async finish(
    id: string,
    sealed: string | undefined,
    search: URLSearchParams,
    { signedIn, client }: { signedIn: string | null; client: From },
  ): Promise<{ user: User; linked: boolean }> {
    const trip = this.open(sealed, id, search);
    const row = this.find(id);
    if (!row?.enabled) throw new SsoFailure("off");
    let found: Awaited<ReturnType<typeof claimsFor>>;
    try {
      const came = new URL(`${trip.redirect}?${search.toString()}`);
      found = await claimsFor(await this.configOf(row), came, trip);
    } catch (error) {
      if (search.get("error") === "access_denied") {
        throw new SsoFailure("cancelled", describe(error));
      }
      // Its keys may be new, so it is asked again the next time.
      this.known.delete(id);
      throw new SsoFailure(
        isAboutTime(error) ? "clock" : "failed",
        describe(error),
      );
    }
    if (trip.link !== null) {
      if (trip.link !== signedIn) {
        throw new SsoFailure("expired", "Somebody else is signed in now");
      }
      return { user: this.link(row, trip.link, found, client), linked: true };
    }
    return { user: this.userFor(row, found, client), linked: false };
  }

  private accountOf(providerId: string, subject: string) {
    return this.parts.db
      .select()
      .from(ssoAccounts)
      .where(
        and(
          eq(ssoAccounts.providerId, providerId),
          eq(ssoAccounts.subject, subject),
        ),
      )
      .get();
  }

  private add(
    { id }: SsoProviderRow,
    userId: string,
    { subject, claims }: Awaited<ReturnType<typeof claimsFor>>,
  ) {
    this.parts.db
      .insert(ssoAccounts)
      .values({
        providerId: id,
        subject,
        userId,
        name: nameOf(claims, subject),
        linkedAt: new Date().toISOString(),
      })
      .run();
  }

  private link(
    row: SsoProviderRow,
    userId: string,
    found: Awaited<ReturnType<typeof claimsFor>>,
    client: From,
  ): User {
    const user = toUser(this.parts.users.get(userId));
    const taken = this.accountOf(row.id, found.subject);
    if (taken) {
      if (taken.userId === userId) return user;
      throw new SsoFailure("linked_elsewhere", "", user);
    }
    const own = this.accountsOf(userId);
    if (own.some(({ provider }) => provider === row.id)) {
      throw new SsoFailure("already_linked", "", user);
    }
    this.add(row, userId, found);
    this.parts.audit.write(self(user, client), {
      action: "account.sso_linked",
      target: { type: "account", id: user.id, name: user.username },
      details: { provider: row.id, name: nameOf(found.claims, found.subject) },
    });
    return user;
  }

  private userFor(
    row: SsoProviderRow,
    found: Awaited<ReturnType<typeof claimsFor>>,
    client: From,
  ): User {
    const { users } = this.parts;
    const email = emailOf(found.claims);
    if (row.emailDomains.length > 0) {
      const domain = email?.email.split("@")[1] ?? "";
      if (!email?.checked || !row.emailDomains.includes(domain)) {
        throw new SsoFailure(
          "domain",
          email?.checked
            ? `${domain} is not allowed`
            : "The provider did not check an email of this person",
        );
      }
    }
    const known = this.accountOf(row.id, found.subject);
    if (!known) return this.create(row, found, email, client);
    const user = toUser(users.get(known.userId));
    if (user.disabled) throw new SsoFailure("disabled", "", user);
    const role = roleOf(row, found.claims);
    return role === null || role === user.role
      ? user
      : this.changeRole(user, role, client);
  }

  private changeRole(user: User, role: User["role"], client: From): User {
    const { users, audit, changed } = this.parts;
    const actor = self(user, client);
    const written = {
      action: "account.changed",
      target: { type: "account", id: user.id, name: user.username },
      details: { role, by: "groups" },
    } as const;
    let after: User;
    try {
      if (user.role === "admin") this.assertWayIn({ user: user.id });
      after = users.change(user.id, { role });
    } catch (error) {
      if (!(error instanceof Problem)) throw error;
      // The last admin stays one, or nobody could change anything again.
      audit.write(actor, { ...written, ok: false });
      return user;
    }
    audit.write(actor, written);
    changed();
    return after;
  }

  private create(
    row: SsoProviderRow,
    found: Awaited<ReturnType<typeof claimsFor>>,
    email: ReturnType<typeof emailOf>,
    client: From,
  ): User {
    const { db, users, audit } = this.parts;
    if (!row.createAccounts) {
      throw new SsoFailure("no_account", nameOf(found.claims, found.subject));
    }
    // An email that nobody checked can be anyone's, so it is not kept.
    const checked = email?.checked ? email.email : null;
    if (checked !== null && users.hasEmail(checked)) {
      throw new SsoFailure("email_taken", checked);
    }
    return atomic(db, () => {
      const wanted = usernameOf(found.claims);
      let username = wanted;
      for (let n = 2; users.findByName(username); n++) {
        username = `${wanted}-${n}`;
      }
      const user = users.create({
        username,
        email: checked,
        role: roleOf(row, found.claims) ?? row.defaultRole,
        passwordHash: null,
      });
      this.add(row, user.id, found);
      audit.write(self(user, client), {
        action: "account.created",
        target: { type: "account", id: user.id, name: user.username },
        details: { role: user.role, provider: row.id },
      });
      return user;
    });
  }
}
