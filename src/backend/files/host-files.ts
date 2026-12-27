import type { z } from "zod";
import type { FileRef } from "../../types/host-protocol.ts";
import { hashToken, newToken } from "../crypto/tokens.ts";

/** A file on this server that a host should get. */
export interface LocalFile {
  name: string;
  size: number;
  sha256: string;
  path: string;
}

/** Files hosts may fetch right now, each with a token for one host. */
export class HostFiles {
  private readonly offers = new Map<
    string,
    { hostId: string; file: LocalFile }
  >();

  /** Lets a host fetch a file until `withdraw` is called. */
  offer(hostId: string, file: LocalFile) {
    const token = newToken();
    const key = hashToken(token);
    this.offers.set(key, { hostId, file });
    const { name, size, sha256 } = file;
    const ref: z.input<typeof FileRef> = {
      name,
      size,
      sha256,
      path: `/host/v1/files/${token}`,
    };
    return { ref, withdraw: () => void this.offers.delete(key) };
  }

  find(hostId: string, token: string): LocalFile | null {
    const offer = this.offers.get(hashToken(token));
    return offer?.hostId === hostId ? offer.file : null;
  }
}
