import { MAX_VIEWER_FRAME } from "../../types/screen-protocol.ts";
import { guestOf, userOf } from "../auth/caller.ts";
import type { SocketRoute } from "../http/sockets.ts";
import type { Services } from "../services.ts";

export function screenSockets({ screens }: Services): SocketRoute[] {
  return [
    {
      method: "WS",
      path: "/ws/v1/machines/:id/screen",
      maxMessage: MAX_VIEWER_FRAME,
      check: ({ params, caller }) =>
        screens.assertMayWatch(params.id ?? "", userOf(caller)),
      handle: ({ params, caller, socket }) => {
        void screens.watch(params.id ?? "", userOf(caller), socket);
      },
    },
    {
      method: "WS",
      path: "/ws/v1/shared/:share/machines/:id/screen",
      maxMessage: MAX_VIEWER_FRAME,
      check: ({ params, caller }) =>
        screens.assertMayWatch(params.id ?? "", guestOf(caller)),
      handle: ({ params, caller, socket }) => {
        void screens.watch(params.id ?? "", guestOf(caller), socket);
      },
    },
  ];
}
