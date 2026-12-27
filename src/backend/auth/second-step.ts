import { randomInt } from "node:crypto";
import type { NewSecondStep, Role, User } from "../../types/accounts.ts";
import type { Actor, AuditLog } from "../audit/audit.ts";
import { hashToken } from "../crypto/tokens.ts";
import type { Vault } from "../crypto/vault.ts";
import { atomic, type Db } from "../db/database.ts";
import { Problem } from "../http/errors.ts";
import type { Settings } from "../settings/settings.ts";
import { toUser, type Users } from "../users/users.ts";
import { addressOf, findStep, newSecret } from "./totp.ts";
import { Waits } from "./waits.ts";

/** What is sealed in the account. */
interface Kept {
  secret: string;
  /** The time step of the last code, since each works once. */
  used: number;
  /** Hashes of the backup codes that are left. */
  codes: string[];
}

interface Parts {
  db: Db;
  users: Users;
  vault: Vault;
  settings: Settings;
  audit: AuditLog;
}

const CODES = 10;
const TICKET_MS = 15 * 60_000;
/** Without letters and digits that look alike. */
const LETTERS = "abcdefghjkmnpqrstuvwxyz23456789";

const context = (userId: string) => `second-step:${userId}`;
const ticketContext = (userId: string) => `second-step-ticket:${userId}`;

function newBackupCode(): string {
  const text = Array.from({ length: 10 }, () => LETTERS[randomInt(31)]);
  return `${text.slice(0, 5).join("")}-${text.slice(5).join("")}`;
}

const plain = (code: string) => code.toLowerCase().replace(/[\s-]/g, "");

const target = ({ id, username }: { id: string; username: string }) => ({
  type: "account",
  id,
  name: username,
});

/** The code that comes after a password: an app on the phone, or a backup. */
export class SecondSteps {
  private readonly parts: Parts;
  /** Whoever gets here knows the password, so nobody else can cause this. */
  private readonly guesses = new Waits({
    free: 5,
    firstMs: 5000,
    maxMs: 15 * 60_000,
  });

  constructor(parts: Parts) {
    this.parts = parts;
  }

  /** What is missing after somebody showed who they are. */
  next(user: User, bySso: boolean): "code" | "set_up" | null {
    if (bySso && !this.parts.settings.get("auth.codeAfterSso")) return null;
    if (user.secondStep) return "code";
    return this.isNeeded(user.role) ? "set_up" : null;
  }

  isNeeded(role: Role): boolean {
    return this.parts.settings.get("auth.codeRoles").includes(role);
  }

  /** Makes a secret. It only counts once a code from it came back. */
  begin(userId: string): NewSecondStep {
    const user = this.parts.users.get(userId);
    this.assertOff(userId);
    const secret = newSecret();
    const ticket = { secret, until: Date.now() + TICKET_MS };
    return {
      secret,
      address: addressOf(secret, user.username),
      ticket: this.parts.vault.seal(
        ticketContext(userId),
        JSON.stringify(ticket),
      ),
    };
  }

  private assertOff(userId: string) {
    if (this.parts.users.get(userId).secondStep !== null) {
      throw new Problem("conflict", "Two step codes are already on");
    }
  }

  /** Turns it on and gives the backup codes. */
  turnOn(
    userId: string,
    { ticket, code }: { ticket: string; code: string },
    actor: Actor,
  ): { user: User; codes: string[] } {
    const { db, users, audit, vault } = this.parts;
    let begun: { secret: string; until: number };
    try {
      begun = JSON.parse(vault.open(ticketContext(userId), ticket));
      if (begun.until < Date.now()) throw new Error("it is too old");
    } catch {
      throw new Problem("bad_request", "That took too long. Begin again");
    }
    this.guesses.take(userId);
    const used = findStep(begun.secret, plain(code), 0);
    if (used === null) throw wrongCode();
    this.guesses.clear(userId);
    const codes = Array.from({ length: CODES }, newBackupCode);
    return atomic(db, () => {
      this.assertOff(userId);
      const user = this.write(userId, {
        secret: begun.secret,
        used,
        codes: codes.map((one) => hashToken(plain(one))),
      });
      audit.write(actor, {
        action: "account.second_step_on",
        target: target(users.get(userId)),
      });
      return { user, codes };
    });
  }

  private write(userId: string, kept: Kept): User {
    const { users, vault } = this.parts;
    const sealed = vault.seal(context(userId), JSON.stringify(kept));
    return users.setSecondStep(userId, sealed);
  }

  private read(userId: string): Kept | null {
    const { secondStep } = this.parts.users.get(userId);
    if (secondStep === null) return null;
    return JSON.parse(this.parts.vault.open(context(userId), secondStep));
  }

  backupCodesLeft(userId: string): number {
    return this.read(userId)?.codes.length ?? 0;
  }

  /** Uses up a code. Throws when it is wrong or was used before. */
  assertCode(userId: string, typed: string, actor: Actor): void {
    const { users, audit } = this.parts;
    this.guesses.take(userId);
    const user = users.get(userId);
    const kept = this.read(userId);
    const code = plain(typed);
    const step = kept && findStep(kept.secret, code, kept.used);
    const hash = hashToken(code);
    if (kept && step !== null) {
      this.write(userId, { ...kept, used: step });
    } else if (kept?.codes.includes(hash)) {
      const codes = kept.codes.filter((one) => one !== hash);
      this.write(userId, { ...kept, codes });
      audit.write(actor, {
        action: "account.backup_code_used",
        target: target(user),
        details: { left: codes.length },
      });
    } else {
      audit.write(actor, {
        action: "account.wrong_code",
        target: target(user),
        ok: false,
      });
      throw wrongCode();
    }
    this.guesses.clear(userId);
  }

  /** New backup codes. The old ones stop working. */
  renewCodes(userId: string, code: string, actor: Actor): string[] {
    this.assertCode(userId, code, actor);
    const kept = this.read(userId);
    if (!kept) throw new Problem("conflict", "Two step codes are off");
    const codes = Array.from({ length: CODES }, newBackupCode);
    this.write(userId, {
      ...kept,
      codes: codes.map((one) => hashToken(plain(one))),
    });
    this.parts.audit.write(actor, {
      action: "account.backup_codes_made",
      target: target(this.parts.users.get(userId)),
    });
    return codes;
  }

  turnOff(userId: string, code: string, actor: Actor): User {
    const { users, audit } = this.parts;
    const user = toUser(users.get(userId));
    if (this.isNeeded(user.role)) {
      throw new Problem("forbidden", "Your role needs two step codes");
    }
    this.assertCode(userId, code, actor);
    audit.write(actor, {
      action: "account.second_step_off",
      target: target(user),
    });
    return users.setSecondStep(userId, null);
  }

  /** For somebody who lost the phone and the backup codes. */
  reset(userId: string, actor: Actor): User {
    const { users, audit } = this.parts;
    audit.write(actor, {
      action: "account.second_step_reset",
      target: target(users.get(userId)),
    });
    this.guesses.clear(userId);
    return users.setSecondStep(userId, null);
  }
}

const wrongCode = () =>
  new Problem("wrong_code", "The code is wrong or was used before");
