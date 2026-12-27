import {
  argon2,
  randomBytes,
  timingSafeEqual,
  type Argon2Parameters,
} from "node:crypto";
import { promisify } from "node:util";
import { Problem } from "../http/errors.ts";

/** The second recommendation of RFC 9106 for memory, on one thread. */
const COST = { memory: 64 * 1024, passes: 3, parallelism: 1 };
const HASH_BYTES = 32;
/** Each takes 64 MB, and they share threads with reading files. */
const AT_ONCE = 2;
const MAX_WAITING = 50;

const derive = promisify(argon2);
let running = 0;
const waiting: (() => void)[] = [];

async function argon2id(parameters: Argon2Parameters): Promise<Buffer> {
  if (running >= AT_ONCE) {
    if (waiting.length >= MAX_WAITING) {
      throw new Problem("too_many_requests", "Too many sign ins at once");
    }
    // The one that ends hands its place over.
    await new Promise<void>((go) => waiting.push(go));
  } else {
    running++;
  }
  try {
    return await derive("argon2id", parameters);
  } finally {
    const next = waiting.shift();
    if (next) next();
    else running--;
  }
}

const text = (bytes: Buffer) => bytes.toString("base64").replaceAll("=", "");

/** Hashes a password into the usual text form, which has the cost in it. */
export async function hashPassword(password: string): Promise<string> {
  const nonce = randomBytes(16);
  const { memory: m, passes: t, parallelism: p } = COST;
  const hash = await argon2id({
    ...COST,
    message: password.normalize("NFKC"),
    nonce,
    tagLength: HASH_BYTES,
  });
  return `$argon2id$v=19$m=${m},t=${t},p=${p}$${text(nonce)}$${text(hash)}`;
}

/** Costs as much as a real one and fits no password. */
const NONE = `$argon2id$v=19$m=${COST.memory},t=${COST.passes},p=${COST.parallelism}$${text(randomBytes(16))}$${text(randomBytes(HASH_BYTES))}`;

/**
 * Checks a password. Without a hash, like for an account that is not there,
 * it takes just as long and says no.
 */
export async function verifyPassword(
  password: string,
  stored: string | null,
): Promise<boolean> {
  const [, m, t, p, nonce = "", hash = ""] =
    /^\$argon2id\$v=19\$m=(\d+),t=(\d+),p=(\d+)\$([^$]+)\$([^$]+)$/.exec(
      stored ?? NONE,
    ) ?? [];
  const wanted = Buffer.from(hash, "base64");
  if (wanted.length < 16) throw new Error("A stored password hash is broken");
  const got = await argon2id({
    message: password.normalize("NFKC"),
    nonce: Buffer.from(nonce, "base64"),
    memory: Number(m),
    passes: Number(t),
    parallelism: Number(p),
    tagLength: wanted.length,
  });
  return timingSafeEqual(got, wanted) && stored !== null;
}

/** Long enough for the length rule and still among the first guesses. */
const COMMON =
  /^(password|passw0rd|qwerty|qwertyuiop|letmein|welcome|admin|administrator|iloveyou|changeme|freshboot|1q2w3e4r5t|abc|abcdefghij|0?123456789?0?)[\d!@#$%.?_-]*$/i;

/** Throws when a new password is too easy. The length is checked before. */
export function assertGoodPassword(password: string, username: string): void {
  const lower = password.toLowerCase();
  if (lower.includes(username.toLowerCase()) && username.length > 3) {
    throw new Problem("weak_password", "The password contains the username");
  }
  if (new Set(lower).size < 5 || COMMON.test(password)) {
    throw new Problem("weak_password", "The password is too easy to guess");
  }
}
