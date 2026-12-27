/**
 * The screen of a system that is being built, for admins to watch. A click
 * could ruin what is being installed, so nothing but what a viewer says about
 * its pictures goes to the host.
 */
import type { WebSocket } from "ws";
import {
  MAX_VIEWER_FRAME,
  mayPass,
  writeControl,
} from "../../types/screen-protocol.ts";
import { Problem } from "../http/errors.ts";
import { end, keepAlive, type SocketRoute } from "../http/sockets.ts";
import { log } from "../log.ts";
import { pass } from "../machines/screens.ts";
import type { Services } from "../services.ts";

export function buildScreenSockets({
  hosts,
  streams,
}: Services): SocketRoute[] {
  const building = (hostId: string, systemId: string) => {
    const host = hosts.get(hostId);
    const system = host.toJSON().systems.find(({ id }) => id === systemId);
    if (!system?.build?.screen) {
      throw new Problem("not_found", "There is nothing to watch right now");
    }
    return { host, system: system.id };
  };

  const ended = (socket: WebSocket) => {
    if (socket.readyState !== socket.OPEN) return;
    socket.send(
      writeControl({
        type: "ended",
        code: "not_found",
        message: "The screen ended",
      }),
    );
    end(socket, 1000, "The screen ended");
  };

  const watch = async (hostId: string, systemId: string, socket: WebSocket) => {
    keepAlive(socket);
    // Nothing gets lost while the host opens its side.
    socket.pause();
    let stream: WebSocket;
    try {
      const { host, system } = building(hostId, systemId);
      stream = await streams.open(host, { kind: "build", system });
    } catch (error) {
      if (!(error instanceof Problem)) {
        log.error("the screen of a build did not open", { error });
      }
      socket.resume();
      return ended(socket);
    }
    stream.on("error", (error) => log.warn("a screen broke", { error }));
    if (socket.readyState !== socket.OPEN) return stream.terminate();
    socket.on("close", () => stream.close());
    stream.on("message", (data: Buffer, isBinary) => {
      if (isBinary) pass(data, stream, socket);
    });
    stream.on("close", () => ended(socket));
    socket.on("message", (data: Buffer, isBinary) => {
      if (isBinary && mayPass(data[0], false)) pass(data, socket, stream);
    });
    stream.resume();
    socket.resume();
  };

  return [
    {
      method: "WS",
      path: "/ws/v1/hosts/:id/systems/:system/screen",
      maxMessage: MAX_VIEWER_FRAME,
      check: ({ params }) =>
        void building(params.id ?? "", params.system ?? ""),
      handle: ({ params, socket }) => {
        void watch(params.id ?? "", params.system ?? "", socket);
      },
    },
  ];
}
