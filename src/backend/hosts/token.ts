import { randomBytes, timingSafeEqual } from "node:crypto";
import fs from "node:fs";

/**
 * Reads the token of the built in host and makes it the first time. The host
 * program in the same container reads the same file.
 */
export function openHostToken(file: string): string {
  try {
    fs.writeFileSync(file, `${randomBytes(32).toString("base64url")}\n`, {
      mode: 0o600,
      flag: "wx",
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  const token = fs.readFileSync(file, "utf8").trim();
  if (token.length < 32) throw new Error(`${file} does not hold a host token`);
  return token;
}

/** Compares two secrets without telling by time how much of them fits. */
export function sameSecret(a: string, b: string): boolean {
  const [left, right] = [Buffer.from(a), Buffer.from(b)];
  return left.length === right.length && timingSafeEqual(left, right);
}
