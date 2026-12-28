import type { WebSocket } from "ws";
import {
  MAX_CONTROL_MESSAGE,
  PROTOCOL_VERSION,
  serverMethods,
} from "../../types/host-protocol.ts";
import type { Caller } from "../auth/permissions.ts";
import type { SocketRoute } from "../http/sockets.ts";
import { version } from "../config.ts";
import type { Services } from "../services.ts";
import { MAX_SCREEN_FRAME } from "../../types/screen-protocol.ts";
import { readEnvelope } from "./remote-host.ts";

const HELLO_MS = 15_000;

function hostIdOf(caller: Caller): string {
  if (caller.kind !== "host") throw new Error("the caller is not a host");
  return caller.hostId;
}

function controlSocket(
  { hosts }: Services,
  hostId: string,
  socket: WebSocket,
  address: string,
) {
  const host = hosts.get(hostId);
  const late = setTimeout(() => socket.terminate(), HELLO_MS);
  socket.on("close", () => clearTimeout(late));
  socket.once("message", (data, isBinary) => {
    clearTimeout(late);
    const message = isBinary ? null : readEnvelope(data);
    if (message?.type !== "request" || message.method !== "hello") {
      socket.close(1008, "The first message must be hello");
      return;
    }
    const answer = (rest: object) =>
      socket.send(
        JSON.stringify({ type: "response", id: message.id, ...rest }),
      );
    const hello = serverMethods.hello.params.safeParse(message.params);
    if (!hello.success) {
      const at = hello.error.issues[0]?.path.join(".");
      answer({
        error: { code: "bad_request", message: `The hello is wrong at ${at}` },
      });
      socket.close(1008, "Wrong hello");
      return;
    }
    const protocol = Math.min(hello.data.protocol, PROTOCOL_VERSION);
    answer({
      result: { protocol, version, host: { id: host.id, name: host.name } },
    });
    hosts.connect(host, socket, hello.data, protocol, address);
  });
}

export function hostSockets(services: Services): SocketRoute[] {
  return [
    {
      method: "WS",
      path: "/host/v1/control",
      maxMessage: MAX_CONTROL_MESSAGE,
      handle: ({ caller, client, socket }) =>
        controlSocket(services, hostIdOf(caller), socket, client.address),
    },
    {
      method: "WS",
      path: "/host/v1/stream/:token",
      maxMessage: MAX_SCREEN_FRAME,
      handle: ({ caller, params, socket }) =>
        services.streams.arrive(hostIdOf(caller), params.token ?? "", socket),
    },
  ];
}
