import { once } from "node:events";
import { WebSocket } from "ws";
import {
  readFrame,
  writeFrame,
  type ScreenFrame,
  type ViewerFrame,
} from "../../src/types/screen-protocol.ts";
import type {
  Machine,
  NewTest,
  Operation,
  Test,
  Upload,
} from "../../src/types/tests.ts";
import type { z } from "zod";

/** Uses the API of a server like a program would. A key goes in `headers`. */
export function client(url: string, headers: Record<string, string> = {}) {
  const call = async <T>(
    method: string,
    path: string,
    body?: object | Buffer,
  ): Promise<T> => {
    const isFile = Buffer.isBuffer(body);
    const type = isFile ? "application/octet-stream" : "application/json";
    const response = await fetch(`${url}/api/v1${path}`, {
      method,
      headers: { ...headers, "Content-Type": type },
      ...(body && {
        body: isFile ? new Uint8Array(body) : JSON.stringify(body),
      }),
    });
    const text = await response.text();
    if (!response.ok) throw new Error(`${method} ${path}: ${text}`);
    return (text && JSON.parse(text)) as T;
  };
  const machine = (id: string) => call<Machine>("GET", `/machines/${id}`);
  return {
    call,
    machine,
    state: async (id: string) => (await machine(id)).state.state,
    open: (test: z.input<typeof NewTest>) => call<Test>("POST", "/tests", test),
    upload: (name: string, content: Buffer) =>
      call<Upload>("POST", `/uploads?name=${name}`, content),
    /** Does something with a machine and waits for how it went. */
    act: (id: string, what: string, body: object = {}) =>
      call<Operation>("POST", `/machines/${id}/${what}?wait=60`, body),
    /** Opens a screen. `each` gets every message of it. */
    async watch(id: string, each: (frame: ScreenFrame) => void) {
      const socket = new WebSocket(
        `${url.replace("http", "ws")}/ws/v1/machines/${id}/screen`,
        { headers },
      );
      const send = (frame: ViewerFrame) => socket.send(writeFrame(frame));
      socket.on("message", (data: Buffer) => {
        const frame = readFrame(data);
        if (!frame) return;
        if (frame.type === "tiles" && !frame.more) {
          const { sequence } = frame;
          send({ type: "viewer", control: { type: "seen", sequence } });
        }
        each(frame);
      });
      await once(socket, "open");
      send({
        type: "viewer",
        control: { type: "start", modes: ["tiles"], audio: false, maxFps: 30 },
      });
      return { socket, send };
    },
  };
}
