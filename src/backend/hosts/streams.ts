import type { WebSocket } from "ws";
import type { StreamTarget } from "../../types/host-protocol.ts";
import { hashToken, newToken } from "../crypto/tokens.ts";
import { Problem } from "../http/errors.ts";
import type { RemoteHost } from "./remote-host.ts";

const OPEN_MS = 15_000;

/**
 * Opens data connections from a host. The server asks on the control socket and
 * the host dials back with a token that works once.
 */
export class HostStreams {
  private readonly expected = new Map<
    string,
    { hostId: string; arrived: (socket: WebSocket) => void }
  >();

  /**
   * Opens one stream. The socket is paused so nothing is missed: add listeners
   * and then call resume().
   */
  async open(host: RemoteHost, target: StreamTarget): Promise<WebSocket> {
    const token = newToken();
    const key = hashToken(token);
    const { promise, resolve, reject } = Promise.withResolvers<WebSocket>();
    this.expected.set(key, { hostId: host.id, arrived: resolve });
    const timer = setTimeout(
      () =>
        reject(new Problem("timed_out", `${host.name} did not open a stream`)),
      OPEN_MS,
    );
    host
      .request("stream.open", { token, target }, { timeoutMs: OPEN_MS })
      .catch(reject);
    try {
      return await promise;
    } finally {
      clearTimeout(timer);
      this.expected.delete(key);
    }
  }

  /** Takes a connection a host made, or closes it when nobody asked. */
  arrive(hostId: string, token: string, socket: WebSocket): void {
    const key = hashToken(token);
    const expected = this.expected.get(key);
    if (expected?.hostId !== hostId) {
      socket.close(1008, "Nobody asked for this stream");
      return;
    }
    this.expected.delete(key);
    socket.pause();
    expected.arrived(socket);
  }
}
