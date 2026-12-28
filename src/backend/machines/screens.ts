import type { WebSocket } from "ws";
import {
  FrameType,
  mayPass,
  writeControl,
  writeFrame,
  type ScreenControl,
} from "../../types/screen-protocol.ts";
import type { GuestCaller, UserCaller } from "../auth/caller.ts";
import { can, type Owned } from "../auth/permissions.ts";
import type { HostStreams } from "../hosts/streams.ts";
import { Problem } from "../http/errors.ts";
import { end, keepAlive } from "../http/sockets.ts";
import { log } from "../log.ts";
import type { Shares } from "../share/shares.ts";
import type { Machines } from "./machines.ts";
import type { Records } from "./records.ts";
import type { MachineRow } from "./tables.ts";

/** Bytes that may wait for a slow reader before the writer has to pause. */
const HIGH = 1024 * 1024;
const LOW = 256 * 1024;
/** The kind of input that is a text. */
const TEXT = 5;
const MAX_VIEWERS = 50;
/** Guests never take all places, and one of them only a few. */
const MAX_GUESTS = 40;
const MAX_OF_ONE_GUEST = 4;

type Watcher = UserCaller | GuestCaller;

/** One browser that shows a screen. */
interface Viewer {
  /** What others call it, to give it control. */
  id: number;
  socket: WebSocket;
  caller: Watcher;
  /** It asked the one in control for it. */
  asks: boolean;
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
  shares: Shares;
}

/**
 * Passes a message on without looking at it. The one who sends has to pause
 * while the other side is slow.
 */
export function pass(data: Buffer, from: WebSocket, to: WebSocket) {
  if (to.readyState !== to.OPEN) return;
  to.send(data, { binary: true }, () => {
    if (from.isPaused && to.bufferedAmount < LOW) from.resume();
  });
  if (to.bufferedAmount > HIGH) from.pause();
}

/**
 * Connects browsers with the screens of machines. Everyone who may see a
 * machine can watch, and one of them at a time is in control. Whoever may
 * change the machine takes control at any time, a guest has to ask for it while
 * somebody else has it.
 */
export class Screens {
  private readonly parts: Parts;
  private readonly rooms = new Map<string, Room>();
  /** Who last took control of a machine, and when. */
  private readonly taken = new Map<string, { name: string; at: number }>();
  /** Who may have left their own text in the clipboard of a machine. */
  private readonly pasted = new Map<string, string>();
  private lastId = 0;
  private closed = false;

  constructor(parts: Parts) {
    this.parts = parts;
    // Somebody may lose the right to look when a test becomes private.
    parts.records.news.on("changed", ({ id, endedAt }) => {
      this.checkRights(id);
      if (endedAt !== null) {
        this.pasted.delete(id);
        this.taken.delete(id);
      }
    });
  }

  /** What somebody may do with the screen of a machine. */
  private rightsOf(caller: Watcher, id: string) {
    if (caller.kind === "guest") return this.parts.shares.rightsOf(caller, id);
    const test: Owned | undefined = this.testOf(id);
    return {
      watch: test !== undefined && can(caller, "see", test),
      control: test !== undefined && can(caller, "change", test),
    };
  }

  /** A machine this caller may watch. */
  private get(id: string, caller: Watcher): MachineRow {
    const machine = this.parts.records.find(id);
    if (!machine || !this.rightsOf(caller, id).watch) {
      throw new Problem("not_found", "There is no such machine");
    }
    return machine;
  }

  /** Throws when this caller can't watch the machine now. */
  assertMayWatch(id: string, caller: Watcher): void {
    this.parts.machines.usable(this.get(id, caller), true);
    const viewers = [...(this.rooms.get(id)?.viewers ?? [])];
    const guests = viewers.filter((one) => one.caller.kind === "guest");
    const same = guests.filter((one) => one.caller.id === caller.id);
    if (
      viewers.length >= MAX_VIEWERS ||
      (caller.kind === "guest" &&
        (guests.length >= MAX_GUESTS || same.length >= MAX_OF_ONE_GUEST))
    ) {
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

  /** Who controls the machine in a browser right now. */
  controller(id: string): { name: string } | null {
    const control = this.rooms.get(id)?.control;
    return control ? { name: control.caller.name } : null;
  }

  /** Who took control of the machine in a browser since a time. */
  takenSince(id: string, since: number): { name: string } | null {
    const last = this.taken.get(id);
    return last && last.at >= since ? { name: last.name } : null;
  }

  /** Text of this person went to the machine, and may be in its clipboard. */
  gaveText(id: string, callerId: string): void {
    this.pasted.set(id, callerId);
  }

  /** A guest has another name now. */
  rename(guest: GuestCaller): void {
    for (const [id, room] of this.rooms) {
      const theirs = [...room.viewers].filter(
        ({ caller }) => caller.id === guest.id,
      );
      if (theirs.length === 0) continue;
      for (const viewer of theirs) viewer.caller = guest;
      this.tellAll(id, room);
    }
  }

  async watch(id: string, caller: Watcher, socket: WebSocket) {
    const { machines, streams } = this.parts;
    const viewer: Viewer = {
      id: (this.lastId = (this.lastId + 1) % 2 ** 32),
      socket,
      caller,
      asks: false,
      stream: null,
    };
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
      else this.tellPeople(room);
      this.tellCount(id, room);
    });
    this.tellCount(id, room);
    this.tellAccess(id, room, viewer);
    this.tellPeople(room);

    // Nothing gets lost while the host opens its side.
    socket.pause();
    let stream: WebSocket;
    try {
      const host = machines.usable(this.get(id, caller), true);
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
      if (!isBinary) return;
      // What is copied is between the machine and the one who uses it.
      const isCopied = data[0] === FrameType.clipboard;
      if (isCopied && viewer.caller.kind === "guest" && room.control !== viewer)
        return;
      pass(data, stream, socket);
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
      if (type === FrameType.answer) {
        if (data.length !== 6) return;
        const person = data.readUInt32BE(2);
        return this.answered(id, room, viewer, person, data[1] === 1);
      }
      const inControl = room.control === viewer;
      if (!mayPass(type, inControl)) return;
      if (type !== FrameType.viewer) machines.used(id);
      // A machine that can't type a text pastes it.
      if (
        type === FrameType.setClipboard ||
        (type === FrameType.input && data[1] === TEXT)
      ) {
        this.gaveText(id, viewer.caller.id);
      }
      pass(data, socket, stream);
    });
    stream.resume();
    socket.resume();
  }

  private stop(viewer: Viewer, { body }: Problem) {
    const { socket, stream } = viewer;
    this.tell(viewer, { type: "ended", ...body });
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
      viewer.asks = false;
      if (room.control === viewer) this.setControl(id, room, null);
      else this.tellPeople(room);
      return;
    }
    const { control } = room;
    if (!this.rightsOf(viewer.caller, id).control) {
      this.tellAccess(id, room, viewer);
    } else if (
      viewer.caller.kind === "guest" &&
      control &&
      control.caller.id !== viewer.caller.id
    ) {
      viewer.asks = true;
      this.tellPeople(room);
    } else {
      this.setControl(id, room, viewer);
    }
  }

  /** Whoever is in control or may take it answers those who asked. */
  private answered(
    id: string,
    room: Room,
    viewer: Viewer,
    person: number,
    give: boolean,
  ) {
    const asker = [...room.viewers].find((one) => one.id === person);
    const mayAnswer =
      room.control === viewer ||
      (viewer.caller.kind === "user" &&
        this.rightsOf(viewer.caller, id).control);
    if (!asker?.asks || !mayAnswer) return;
    asker.asks = false;
    if (give && this.rightsOf(asker.caller, id).control) {
      this.setControl(id, room, asker);
    } else {
      this.tellPeople(room);
    }
  }

  private setControl(id: string, room: Room, viewer: Viewer | null) {
    const before = room.control;
    if (before === viewer) return;
    // Keys the old one still holds would stay down.
    const old = before?.stream;
    if (old?.readyState === old?.OPEN)
      old?.send(writeFrame({ type: "release" }));
    // Nobody has to wait for an answer when nobody is there to give one.
    const next =
      viewer ??
      [...room.viewers].find(
        (one) =>
          one !== before && one.asks && this.rightsOf(one.caller, id).control,
      ) ??
      null;
    if (next) next.asks = false;
    if (next?.caller.kind === "guest") this.clearClipboard(id, next);
    room.control = next;
    if (next) this.taken.set(id, { name: next.caller.name, at: Date.now() });
    this.tellAll(id, room);
    this.parts.records.setLive(id, {
      control: next && { name: next.caller.name },
    });
  }

  /**
   * A guest gets the clipboard of the machine, but not what somebody else put
   * in there from their own computer. It is not known who used the machine
   * before the server started, so that counts as somebody else.
   */
  private clearClipboard(id: string, { caller, stream }: Viewer) {
    if (this.pasted.get(id) === caller.id) return;
    stream?.send(writeFrame({ type: "setClipboard", text: "" }));
    this.gaveText(id, caller.id);
  }

  private tellAll(id: string, room: Room) {
    for (const one of room.viewers) this.tellAccess(id, room, one);
    this.tellPeople(room);
  }

  private tellAccess(id: string, { control }: Room, viewer: Viewer) {
    const mayControl = this.rightsOf(viewer.caller, id).control;
    this.tell(viewer, {
      type: "access",
      control: control === viewer,
      ...(control && control !== viewer && { by: control.caller.name }),
      mayControl,
      ...(viewer.caller.kind === "guest" && mayControl && { mustAsk: true }),
    });
  }

  /** Who is here. Somebody with several tabs is in it once. */
  private tellPeople({ viewers, control }: Room) {
    const people = new Map<string, Viewer>();
    for (const viewer of viewers) {
      const { caller, asks } = viewer;
      const known = people.get(caller.id);
      if (!known || viewer === control || (asks && known !== control)) {
        people.set(caller.id, viewer);
      }
    }
    for (const viewer of viewers) {
      this.tell(viewer, {
        type: "people",
        people: [...people.values()].map((one) => ({
          id: one.id,
          name: one.caller.name,
          guest: one.caller.kind === "guest" && !one.caller.known,
          you: one.caller.id === viewer.caller.id,
          control: one === control,
          asks: one.asks,
        })),
      });
    }
  }

  private tell({ socket }: Viewer, control: ScreenControl) {
    if (socket.readyState === socket.OPEN) socket.send(writeControl(control));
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
    for (const viewer of [...room.viewers]) {
      if (this.rightsOf(viewer.caller, id).watch) continue;
      end(viewer.socket, 1008, "Your access ended");
    }
  }
}
