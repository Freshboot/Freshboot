import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
} from "node:crypto";

const VERSION = "v1";
const NONCE = 12;
const TAG = 16;

/**
 * Seals secrets that are kept in the database, like tokens for Git servers.
 * The key is a file in /data/keys, so a copy of the database alone is no use.
 */
export class Vault {
  private readonly key: Buffer;

  constructor(secret: string) {
    this.key = createHash("sha256").update(secret).digest();
  }

  /**
   * The context says what the value is, like "git-token:g_1". Opening needs
   * the same one, so a sealed value can't be moved to another place.
   */
  seal(context: string, value: string): string {
    const nonce = randomBytes(NONCE);
    const cipher = createCipheriv("aes-256-gcm", this.key, nonce);
    cipher.setAAD(Buffer.from(context));
    const sealed = Buffer.concat([
      nonce,
      cipher.update(value, "utf8"),
      cipher.final(),
      cipher.getAuthTag(),
    ]);
    return `${VERSION}.${sealed.toString("base64url")}`;
  }

  /** Throws when the value, the context or the key is not the right one. */
  open(context: string, sealed: string): string {
    const [version, text = ""] = sealed.split(".");
    const data = Buffer.from(text, "base64url");
    if (version !== VERSION || data.length < NONCE + TAG) {
      throw new Error(`The sealed value for ${context} is broken`);
    }
    const decipher = createDecipheriv(
      "aes-256-gcm",
      this.key,
      data.subarray(0, NONCE),
      { authTagLength: TAG },
    );
    decipher.setAAD(Buffer.from(context));
    decipher.setAuthTag(data.subarray(-TAG));
    try {
      return (
        decipher.update(data.subarray(NONCE, -TAG), undefined, "utf8") +
        decipher.final("utf8")
      );
    } catch (error) {
      throw new Error(
        `The sealed value for ${context} can't be opened with this key`,
        { cause: error },
      );
    }
  }
}
