import type { Identify } from "../http/authz.ts";
import { sameSecret } from "../hosts/token.ts";
import { BUILTIN_HOST } from "../hosts/registry.ts";

/** Finds out who is asking. In development everyone is an admin. */
export function createIdentify(options: {
  hostToken: string;
  dev: boolean;
}): Identify {
  return async (request) => {
    const token = /^Bearer (\S+)$/i.exec(
      request.headers.authorization ?? "",
    )?.[1];
    if (token !== undefined) {
      return sameSecret(token, options.hostToken)
        ? { kind: "host", hostId: BUILTIN_HOST }
        : { kind: "nobody" };
    }
    if (options.dev) {
      return { kind: "user", id: "dev", name: "Developer", role: "admin" };
    }
    return { kind: "nobody" };
  };
}
