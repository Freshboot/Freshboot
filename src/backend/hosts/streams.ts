import { createHash } from "node:crypto";
import type { WebSocket } from "ws";
import { z } from "zod";
import { Count, ErrorBody } from "../../types/common.ts";
import type { StreamTarget } from "../../types/host-protocol.ts";
import { hashToken, newToken } from "../crypto/tokens.ts";
import { Problem } from "../http/errors.ts";
import { keepAlive } from "../http/sockets.ts";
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
    keepAlive(socket);
    socket.pause();
    expected.arrived(socket);
  }
}

/** What a host says about a file stream in its text messages. */
const FileMessage = z.discriminatedUnion("type", [
  z.object({ type: z.literal("end"), size: Count, sha256: z.string() }),
  z.object({ type: z.literal("error"), error: ErrorBody }),
]);

/**
 * Reads the file a stream carries, piece by piece and only as fast as it is
 * taken. It throws when the file was cut or changed on the way.
 */
export async function* readFile(socket: WebSocket): AsyncGenerator<Buffer> {
  const hash = createHash("sha256");
  let size = 0;
  const parts: Buffer[] = [];
  let over: Problem | "complete" | undefined;
  let news = Promise.withResolvers<void>();
  const finish = (how: Problem | "complete") => {
    over ??= how;
    news.resolve();
  };
  socket.on("message", (data: Buffer, isBinary) => {
    if (over) return;
    if (isBinary) {
      hash.update(data);
      size += data.length;
      parts.push(data);
      socket.pause();
      return news.resolve();
    }
    let message;
    try {
      message = FileMessage.parse(JSON.parse(data.toString()));
    } catch {
      return finish(
        new Problem("internal", "The host sent something unreadable"),
      );
    }
    if (message.type === "error") {
      return finish(new Problem(message.error.code, message.error.message));
    }
    const whole =
      message.size === size && message.sha256 === hash.digest("hex");
    finish(
      whole ? "complete" : new Problem("internal", "The file arrived damaged"),
    );
  });
  socket.on("close", () =>
    finish(new Problem("host_lost", "The connection broke in the middle")),
  );
  try {
    for (;;) {
      const part = parts.shift();
      if (part) {
        yield part;
      } else if (over) {
        if (over !== "complete") throw over;
        return;
      } else {
        news = Promise.withResolvers();
        socket.resume();
        await news.promise;
      }
    }
  } finally {
    socket.terminate();
  }
}
