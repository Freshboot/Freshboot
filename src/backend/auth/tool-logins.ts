/**
 * Signs in the command line tool without anybody copying a key: the tool asks,
 * a person who is signed in looks at the short code in a browser and says yes,
 * and the tool gets a key of its own. Requests live in memory and are over
 * after some minutes.
 */
import { randomInt } from "node:crypto";
import type {
  NewToolLogin,
  ToolKey,
  ToolLoginRequest,
  ToolLoginStarted,
} from "../../types/accounts.ts";
import { hashToken, newToken } from "../crypto/tokens.ts";
import { networkOf } from "../http/addresses.ts";
import { Problem } from "../http/errors.ts";
import { lowerRole } from "./permissions.ts";

const LIFETIME_MS = 10 * 60_000;
const INTERVAL_SECONDS = 3;
const MOST = 500;
const MOST_PER_ADDRESS = 10;
/** No vowels and no digits, so a code never reads like a word or a mistake. */
const LETTERS = "BCDFGHJKLMNPQRSTVWXZ";

interface Pending {
  code: string;
  secretHash: string;
  computer: string;
  role: ToolLoginRequest["role"] | undefined;
  address: string;
  createdAt: number;
  /** Null until a person answered. A key of null is a no. */
  answer: { key: string | null } | null;
}

const four = () =>
  Array.from({ length: 4 }, () => LETTERS[randomInt(LETTERS.length)]).join("");

/** What a person types counts with or without the dash, in any case. */
const clean = (code: string) => code.toUpperCase().replaceAll(/[^A-Z]/g, "");

const over = () =>
  new Problem(
    "not_found",
    "This sign in request is over. Start it again from the tool",
  );

export class ToolLogins {
  private readonly pending = new Map<string, Pending>();

  start(input: NewToolLogin, address: string): ToolLoginStarted {
    this.sweep();
    const network = networkOf(address);
    const fromThere = [...this.pending.values()].filter(
      (one) => networkOf(one.address) === network,
    );
    if (this.pending.size >= MOST || fromThere.length >= MOST_PER_ADDRESS) {
      throw new Problem(
        "too_many_requests",
        "Too many sign in requests are waiting. Try again in a few minutes",
      );
    }
    const code = `${four()}-${four()}`;
    const secret = newToken();
    const createdAt = Date.now();
    this.pending.set(clean(code), {
      code,
      secretHash: hashToken(secret),
      computer: input.computer,
      role: input.role,
      address,
      createdAt,
      answer: null,
    });
    return {
      code,
      secret,
      expiresAt: new Date(createdAt + LIFETIME_MS).toISOString(),
      intervalSeconds: INTERVAL_SECONDS,
    };
  }

  private sweep() {
    for (const [code, { createdAt }] of this.pending) {
      if (createdAt + LIFETIME_MS <= Date.now()) this.pending.delete(code);
    }
  }

  private waiting(code: string): Pending {
    this.sweep();
    const found = this.pending.get(clean(code));
    if (!found || found.answer) throw over();
    return found;
  }

  /** What a person is asked to approve. Their role is the most it can get. */
  look(code: string, role: ToolLoginRequest["role"]): ToolLoginRequest {
    const found = this.waiting(code);
    return {
      code: found.code,
      computer: found.computer,
      role: lowerRole(found.role ?? role, role),
      address: found.address,
      createdAt: new Date(found.createdAt).toISOString(),
      expiresAt: new Date(found.createdAt + LIFETIME_MS).toISOString(),
    };
  }

  /** `key` makes the key the tool gets. Null turns the request down. */
  answer(code: string, key: (() => string) | null): void {
    const found = this.waiting(code);
    found.answer = { key: key?.() ?? null };
  }

  /** The tool asks whether somebody answered. A key is given only once. */
  collect(secret: string): ToolKey {
    this.sweep();
    const hash = hashToken(secret);
    const entry = [...this.pending].find(
      ([, { secretHash }]) => secretHash === hash,
    );
    if (!entry) throw over();
    const [code, { answer }] = entry;
    if (!answer) return { state: "waiting", key: null };
    this.pending.delete(code);
    return answer.key === null
      ? { state: "denied", key: null }
      : { state: "approved", key: answer.key };
  }
}
