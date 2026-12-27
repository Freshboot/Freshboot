import tls from "node:tls";
import type { NewHostJoinResult } from "../../types/api.ts";
import { fingerprintOf } from "./joins.ts";

const LOOK_MS = 5000;

type Certificate = Pick<NewHostJoinResult, "certificate" | "fingerprint">;

/**
 * Looks at the certificate this server has at its address from outside. One that
 * nobody trusts has to be pinned, or the host would refuse it.
 */
export function lookAtCertificate(server: string): Promise<Certificate> {
  const { protocol, hostname, port } = new URL(server);
  if (protocol === "http:") {
    return Promise.resolve({ certificate: "none", fingerprint: null });
  }
  const host = hostname.replace(/^\[|\]$/g, "");
  const { promise, resolve } = Promise.withResolvers<Certificate>();
  const unknown = () => resolve({ certificate: "unknown", fingerprint: null });
  const socket = tls.connect(
    {
      host,
      port: Number(port || 443),
      // It only looks. The host does the check that counts.
      rejectUnauthorized: false,
      ...(!/^[\d.]+$|:/.test(host) && { servername: host }),
    },
    () => {
      const { raw } = socket.getPeerCertificate();
      if (socket.authorized) {
        resolve({ certificate: "trusted", fingerprint: null });
      } else if (raw) {
        resolve({ certificate: "pinned", fingerprint: fingerprintOf(raw) });
      } else unknown();
      socket.destroy();
    },
  );
  socket.setTimeout(LOOK_MS, () => socket.destroy());
  socket.on("error", unknown);
  socket.on("close", unknown);
  return promise;
}

/** Whether only programs on the same computer reach it. */
export function isLoopback(server: string): boolean {
  const { hostname } = new URL(server);
  return /^(localhost|127\.[\d.]+|\[::1\])$/.test(hostname);
}

const run = (image: string, env: Record<string, string>) =>
  [
    "docker run -d --name freshboot-host --restart unless-stopped",
    "--device /dev/kvm --stop-timeout 15 -v freshboot-host-data:/data",
    ...Object.entries(env).map(([name, value]) => `-e ${name}=${value}`),
    image,
  ].join(" \\\n  ");

/** Starts the same host from another image. It remembers who it is. */
export const updateCommand = (image: string) =>
  [
    `docker pull ${image}`,
    "docker rm -f freshboot-host",
    run(image, { FRESHBOOT_MODE: "host" }),
  ].join("\n");

/**
 * What to run on the other server. Every value in it was checked to have no
 * character that means something to a shell or to YAML.
 */
export function joinCommand(
  image: string,
  server: string,
  code: string,
  fingerprint: string | null,
): Pick<NewHostJoinResult, "command" | "compose"> {
  const env = {
    FRESHBOOT_MODE: "host",
    FRESHBOOT_SERVER: server,
    FRESHBOOT_JOIN_CODE: code,
    ...(fingerprint && { FRESHBOOT_SERVER_FINGERPRINT: fingerprint }),
    ...(server.startsWith("http:") && { FRESHBOOT_ALLOW_HTTP: "true" }),
  };
  const compose = `services:
  freshboot-host:
    image: ${image}
    container_name: freshboot-host
    restart: unless-stopped
    devices:
      - /dev/kvm
    volumes:
      - freshboot-host-data:/data
    stop_grace_period: 15s
    environment:
${Object.entries(env)
  .map(([name, value]) => `      ${name}: "${value}"`)
  .join("\n")}

volumes:
  freshboot-host-data:
`;
  return { command: run(image, env), compose };
}
