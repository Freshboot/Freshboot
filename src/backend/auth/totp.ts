/** Codes that change every 30 seconds, as authenticator apps make them. */
import { createHmac, randomBytes } from "node:crypto";

const STEP_MS = 30_000;
const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

/** In base32, the way every app takes it. */
export function newSecret(): string {
  // One letter holds 5 bits, and 256 is a multiple of 32, so this is even.
  return [...randomBytes(32)].map((byte) => ALPHABET[byte % 32]).join("");
}

function bytesOf(secret: string): Buffer {
  let bits = "";
  for (const letter of secret) {
    bits += ALPHABET.indexOf(letter).toString(2).padStart(5, "0");
  }
  return Buffer.from((bits.match(/.{8}/g) ?? []).map((b) => parseInt(b, 2)));
}

/** RFC 6238 with SHA-1 and 6 digits, which is all that every app knows. */
export function codeAt(secret: string, step: number): string {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const mac = createHmac("sha1", bytesOf(secret)).update(counter).digest();
  const at = mac.readUInt8(mac.length - 1) & 15;
  const number = (mac.readUInt32BE(at) & 0x7fffffff) % 1_000_000;
  return String(number).padStart(6, "0");
}

export const stepAt = (time: number) => Math.floor(time / STEP_MS);

/**
 * The step a code belongs to, or null when it is wrong. One step before and
 * after counts too, for clocks that are a bit off. Steps up to `used` don't.
 */
export function findStep(
  secret: string,
  code: string,
  used: number,
): number | null {
  const now = stepAt(Date.now());
  const steps = [now, now - 1, now + 1].filter((step) => step > used);
  return steps.find((step) => codeAt(secret, step) === code) ?? null;
}

/** What the QR code says. */
export function addressOf(secret: string, account: string): string {
  const label = `Freshboot:${encodeURIComponent(account)}`;
  return `otpauth://totp/${label}?secret=${secret}&issuer=Freshboot`;
}
