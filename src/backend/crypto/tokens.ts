import {
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";
import fs from "node:fs";

/** An id for something new, like "u_dBjftJeZ4CVP". */
export const newId = (prefix: string) =>
  `${prefix}_${randomBytes(12).toString("base64url")}`;

/** A secret nobody can guess. Store only its hash. */
export const newToken = () => randomBytes(32).toString("base64url");

/** Fine for our own random tokens, never for passwords. */
export const hashToken = (token: string) =>
  createHash("sha256").update(token).digest("base64url");

/** Compares two secrets without telling by time how much of them fits. */
export function sameSecret(a: string, b: string): boolean {
  const key = randomBytes(32);
  const mac = (text: string) => createHmac("sha256", key).update(text).digest();
  return timingSafeEqual(mac(a), mac(b));
}

/** Reads a secret from a file and makes it the first time. */
export function openSecretFile(file: string): string {
  try {
    fs.writeFileSync(file, `${newToken()}\n`, {
      mode: 0o600,
      flag: "wx",
      flush: true,
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  const secret = fs.readFileSync(file, "utf8").trim();
  if (secret.length < 32) throw new Error(`${file} does not hold a secret`);
  return secret;
}
