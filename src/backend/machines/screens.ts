import type { WebSocket } from "ws";
import {
  FrameType,
  mayPass,
  writeControl,
  writeFrame,
} from "../../types/screen-protocol.ts";
import type { UserCaller } from "../auth/caller.ts";
import { can, type Owned } from "../auth/permissions.ts";
import type { HostStreams } from "../hosts/streams.ts";
import { Problem } from "../http/errors.ts";
import { end, keepAlive } from "../http/sockets.ts";
import { log } from "../log.ts";
import type { Machines } from "./machines.ts";
import type { Records } from "./records.ts";

/** Bytes that may wait for a slow reader before the writer has to pause. */
const HIGH = 1024 * 1024;
const LOW = 256 * 1024;
const MAX_VIEWERS = 50;

/** One browser that shows a screen. */
interface Viewer {
  socket: WebSocket;
  caller: UserCaller;
  /** Null until the host opened it. */
  stream: WebSocket | null;
}

interface Room {
  viewers: Set<Viewer>;
  control: Viewer | null;
}

interface Parts {
  records: Records;
  machines: Machines;
  streams: HostStreams;
}

/** What somebody may do with the screen of a machine. */
function rightsOf(caller: UserCaller, test: Owned | undefined) {
  return {
    watch: test !== undefined && can(caller, "see", test),
    control: test !== undefined && can(caller, "change", test),
  };
}

/**
 * Passes a message on without looking at it. The one who sends has to pause
 * while the other side is slow.
 */
function pass(data: Buffer, from: WebSocket, to: WebSocket) {
  if (to.readyState !== to.OPEN) return;
  to.send(data, { binary: true }, () => {
    if (from.isPaused && to.bufferedAmount < LOW) from.resume();
  });
  if (to.bufferedAmount > HIGH) from.pause();
}

/**
 * Connects browsers with the screens of machines. Everyone who may see a
 * machine can watch, and one of them at a time is in control.
 */
export class Screens {
  private readonly parts: Parts;
  private readonly rooms = new Map<string, Room>();
  private closed = false;

  constructor(parts: Parts) {
    this.parts = parts;
    // Somebody may lose the right to look when a test becomes private.
    parts.records.news.on("changed", ({ id }) => this.checkRights(id));
  }

  /** Throws when this caller can't watch the machine now. */
  assertMayWatch(id: string, caller: UserCaller): void {
    const { records, machines } = this.parts;
    machines.usable(records.get(id, caller, "see"));
    if ((this.rooms.get(id)?.viewers.size ?? 0) >= MAX_VIEWERS) {
      throw new Problem("conflict", "Too many people look at this machine");
    }
  }

  /** Someone else who is in control, so the API may not get in between. */
  assertFree(id: string, callerId: string): void {
    const control = this.rooms.get(id)?.control;
    if (control && control.caller.id !== callerId) {
      throw new Problem(
        "conflict",
        `${control.caller.name} is in control of this machine`,
      );
    }
  }

  async watch(id: string, caller: UserCaller, socket: WebSocket) {
    const { records, machines, streams } = this.parts;
    const viewer: Viewer = { socket, caller, stream: null };
    const room = this.rooms.get(id) ?? { viewers: new Set(), control: null };
    this.rooms.set(id, room);
    room.viewers.add(viewer);
    keepAlive(socket);
    socket.on("close", () => {
      viewer.stream?.close();
      if (this.closed) return;
      room.viewers.delete(viewer);
      if (room.viewers.size === 0) this.rooms.delete(id);
      if (room.control === viewer) this.setControl(id, room, null);
      this.tellCount(id, room);
    });
    this.tellCount(id, room);
    this.tellAccess(id, room, viewer);

    // Nothing gets lost while the host opens its side.
    socket.pause();
    let stream: WebSocket;
    try {
      const host = machines.usable(records.get(id, caller, "see"));
      stream = await streams.open(host, { kind: "screen", machine: id });
    } catch (error) {
      const problem =
        error instanceof Problem
          ? error
          : new Problem("internal", "Something went wrong on the server");
      if (problem !== error) log.error("a screen did not open", { error });
      socket.resume();
      return this.stop(viewer, problem);
    }
    stream.on("error", (error) => log.warn("a screen broke", { error }));
    if (socket.readyState !== socket.OPEN) return stream.terminate();
    viewer.stream = stream;

    stream.on("message", (data: Buffer, isBinary) => {
      if (isBinary) pass(data, stream, socket);
    });
    stream.on("close", (code) => {
      if (code === 1000) return end(socket, 1000, "The screen ended");
      this.stop(viewer, new Problem("host_lost", "The host is gone"));
    });
    socket.on("message", (data: Buffer, isBinary) => {
      // Nothing counts any more once the access ended.
      if (!isBinary || socket.readyState !== socket.OPEN) return;
      const type = data[0];
      if (type === FrameType.wantControl) {
        return this.askedForControl(id, room, viewer, data[1] === 1);
      }
      const inControl = room.control === viewer;
      if (!mayPass(type, inControl)) return;
      if (type !== FrameType.viewer) machines.used(id);
      pass(data, socket, stream);
    });
    stream.resume();
    socket.resume();
  }

  private stop({ socket, stream }: Viewer, { body }: Problem) {
    if (socket.readyState === socket.OPEN) {
      socket.send(writeControl({ type: "ended", ...body }));
    }
    end(socket, 1000, "The screen ended");
    stream?.close();
  }

  private askedForControl(
    id: string,
    room: Room,
    viewer: Viewer,
    take: boolean,
  ) {
    if (!take) {
      if (room.control === viewer) this.setControl(id, room, null);
      return;
    }
    const test = this.testOf(id);
    if (rightsOf(viewer.caller, test).control) {
      this.setControl(id, room, viewer);
    } else {
      this.tellAccess(id, room, viewer);
    }
  }

  private setControl(id: string, room: Room, viewer: Viewer | null) {
    const before = room.control;
    if (before === viewer) return;
    // Keys the old one still holds would stay down.
    const old = before?.stream;
    if (old?.readyState === old?.OPEN)
      old?.send(writeFrame({ type: "release" }));
    room.control = viewer;
    for (const one of room.viewers) this.tellAccess(id, room, one);
    this.parts.records.setLive(id, {
      control: viewer && { name: viewer.caller.name },
    });
  }

  private tellAccess(id: string, { control }: Room, viewer: Viewer) {
    if (viewer.socket.readyState !== viewer.socket.OPEN) return;
    viewer.socket.send(
      writeControl({
        type: "access",
        control: control === viewer,
        ...(control && control !== viewer && { by: control.caller.name }),
        mayControl: rightsOf(viewer.caller, this.testOf(id)).control,
      }),
    );
  }

  private tellCount(id: string, room: Room) {
    this.parts.records.setLive(id, { viewers: room.viewers.size });
  }

  close(): void {
    this.closed = true;
  }

  private testOf(id: string) {
    const { records } = this.parts;
    const machine = records.find(id);
    return machine && records.findTest(machine.testId);
  }

  private checkRights(id: string) {
    const room = this.rooms.get(id);
    if (!room) return;
    const test = this.testOf(id);
    for (const viewer of [...room.viewers]) {
      if (rightsOf(viewer.caller, test).watch) continue;
      end(viewer.socket, 1008, "Your access ended");
    }
  }
}
