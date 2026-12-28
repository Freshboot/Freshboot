/**
 * What travels on a screen stream between a host and a browser. ARCHITECTURE.md
 * has the byte layout. This side reads what machines send and writes what
 * viewers send, go/internal/protocol/frames.go does the opposite, and
 * protocol/frames.json holds both together. Numbers are big endian.
 */
import { z } from "zod";
import { Code, Count, Message } from "./common.ts";

/** The first byte of every message. */
export const FrameType = {
  // From the machine.
  tiles: 0x01,
  video: 0x02,
  audio: 0x03,
  cursor: 0x04,
  clipboard: 0x05,
  size: 0x06,
  control: 0x07,
  // From the person in control.
  input: 0x10,
  setClipboard: 0x11,
  setSize: 0x12,
  // From every viewer.
  viewer: 0x20,
  /** For the server, a host never gets it. */
  wantControl: 0x21,
  /** Also for the server. */
  answer: 0x22,
} as const;

/** Largest message a viewer may send, in bytes. */
export const MAX_VIEWER_FRAME = 256 * 1024 + 1;
/** Largest message a host may send, in bytes. */
export const MAX_SCREEN_FRAME = 16 * 1024 * 1024;

/**
 * Whether the server lets a message from a browser through to the host. What
 * touches the machine is only for the person in control, and anything that is
 * not on the list is dropped.
 */
export function mayPass(type: number | undefined, inControl: boolean): boolean {
  if (type === FrameType.viewer) return true;
  return (
    inControl &&
    (type === FrameType.input ||
      type === FrameType.setClipboard ||
      type === FrameType.setSize)
  );
}

/** Said by the host, and by the server for "access" and "people". */
export const ScreenControl = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("mode"),
    mode: z.enum(["tiles", "video"]),
    /** For VideoDecoder, only with video. */
    codec: z.string().max(64).optional(),
    audio: z.boolean(),
  }),
  z.object({
    type: z.literal("access"),
    control: z.boolean(),
    /** Who is in control, when it is someone else. */
    by: z.string().max(200).optional(),
    /** This viewer may take control. */
    mayControl: z.boolean().optional(),
    /** But not from somebody else, only ask them for it. */
    mustAsk: z.boolean().optional(),
  }),
  /** Everyone who looks at the machine, whenever that changes. */
  z.object({
    type: z.literal("people"),
    people: z
      .array(
        z.object({
          id: Count,
          name: z.string().max(200),
          /** Without an account, so the name can be anything. */
          guest: z.boolean(),
          you: z.boolean(),
          control: z.boolean(),
          /** Waits for whoever is in control to say yes. */
          asks: z.boolean(),
        }),
      )
      .max(100),
  }),
  z.object({ type: z.literal("pong"), id: Count }),
  /** The last message of a stream that ends on purpose. */
  z.object({ type: z.literal("ended"), code: Code, message: Message }),
]);
export type ScreenControl = z.infer<typeof ScreenControl>;

/** Said by a viewer. It changes only what this viewer gets. */
export const ViewerControl = z.discriminatedUnion("type", [
  /** The first message, and again to change something. */
  z.object({
    type: z.literal("start"),
    /** Modes this browser can show, best first. */
    modes: z
      .array(z.enum(["tiles", "video"]))
      .min(1)
      .max(2),
    audio: z.boolean(),
    maxFps: z.int().min(1).max(60),
    /** Smaller pictures for the wall. Missing means full size. */
    maxWidth: z.int().min(64).max(7680).optional(),
  }),
  z.object({ type: z.literal("pause") }),
  /** Newest picture that was drawn. The host waits for it when it is ahead. */
  z.object({ type: z.literal("seen"), sequence: Count }),
  z.object({ type: z.literal("key_frame") }),
  z.object({ type: z.literal("ping"), id: Count }),
]);
export type ViewerControl = z.infer<typeof ViewerControl>;

export interface Tile {
  x: number;
  y: number;
  width: number;
  height: number;
  format: "jpeg" | "png" | "webp";
  data: Uint8Array;
}

export type ScreenFrame =
  | {
      type: "tiles";
      sequence: number;
      /** Microseconds on the clock that video and sound share. */
      time: number;
      /** The picture is exact now, nothing better follows. */
      lossless: boolean;
      /** More messages follow for the same picture. */
      more: boolean;
      tiles: Tile[];
    }
  | {
      type: "video";
      sequence: number;
      time: number;
      keyFrame: boolean;
      /**
       * The part of the picture that is new. Draw only this, since tiles may
       * have made the rest sharper. Without a size nothing is drawn, but the
       * decoder still needs the data.
       */
      x: number;
      y: number;
      width: number;
      height: number;
      /** H.264 in Annex B form. */
      data: Uint8Array;
    }
  | { type: "audio"; time: number; data: Uint8Array }
  | { type: "cursor"; kind: "hidden" }
  | { type: "cursor"; kind: "moved"; x: number; y: number }
  | {
      type: "cursor";
      kind: "shape";
      width: number;
      height: number;
      hotX: number;
      hotY: number;
      png: Uint8Array;
    }
  | { type: "clipboard"; text: string }
  | {
      type: "size";
      /** The machine's screen. Input uses these pixels. */
      width: number;
      height: number;
      /** What tiles and video are drawn in, smaller with maxWidth. */
      pictureWidth: number;
      pictureHeight: number;
      scalePercent: number;
      rotation: number;
    }
  | { type: "control"; control: ScreenControl };

const tileFormats = ["jpeg", "png", "webp"] as const;

/** Reads numbers in order. DataView throws a RangeError past the end. */
class Reader {
  private readonly view: DataView;
  private readonly bytes: Uint8Array;
  private at = 1;

  constructor(bytes: Uint8Array) {
    this.bytes = bytes;
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }

  u8(): number {
    return this.view.getUint8(this.at++);
  }

  u16(): number {
    this.at += 2;
    return this.view.getUint16(this.at - 2);
  }

  u32(): number {
    this.at += 4;
    return this.view.getUint32(this.at - 4);
  }

  u64(): number {
    this.at += 8;
    return Number(this.view.getBigUint64(this.at - 8));
  }

  take(length: number): Uint8Array {
    if (this.at + length > this.bytes.length) throw new RangeError("cut short");
    this.at += length;
    return this.bytes.subarray(this.at - length, this.at);
  }

  rest(): Uint8Array {
    return this.bytes.subarray(this.at);
  }
}

/**
 * Reads one message from a machine. Gives null for a type this version does
 * not know, and throws when the message is broken.
 */
export function readFrame(bytes: Uint8Array): ScreenFrame | null {
  const from = new Reader(bytes);
  switch (bytes[0]) {
    case FrameType.tiles: {
      const sequence = from.u32();
      const time = from.u64();
      const flags = from.u8();
      const tiles = Array.from({ length: from.u16() }, (): Tile => {
        const [x, y, width, height] = [
          from.u16(),
          from.u16(),
          from.u16(),
          from.u16(),
        ];
        const format = tileFormats[from.u8() - 1];
        if (!format) throw new RangeError("unknown tile format");
        return { x, y, width, height, format, data: from.take(from.u32()) };
      });
      return {
        type: "tiles",
        sequence,
        time,
        lossless: (flags & 1) !== 0,
        more: (flags & 2) !== 0,
        tiles,
      };
    }
    case FrameType.video:
      return {
        type: "video",
        sequence: from.u32(),
        time: from.u64(),
        keyFrame: (from.u8() & 1) !== 0,
        x: from.u16(),
        y: from.u16(),
        width: from.u16(),
        height: from.u16(),
        data: from.rest(),
      };
    case FrameType.audio:
      return { type: "audio", time: from.u64(), data: from.rest() };
    case FrameType.cursor: {
      const kind = from.u8();
      if (kind === 0) return { type: "cursor", kind: "hidden" };
      if (kind === 1) {
        return {
          type: "cursor",
          kind: "shape",
          width: from.u16(),
          height: from.u16(),
          hotX: from.u16(),
          hotY: from.u16(),
          png: from.rest(),
        };
      }
      if (kind === 2) {
        return { type: "cursor", kind: "moved", x: from.u16(), y: from.u16() };
      }
      throw new RangeError("unknown cursor kind");
    }
    case FrameType.clipboard:
      return { type: "clipboard", text: decodeText(from.rest()) };
    case FrameType.size:
      return {
        type: "size",
        width: from.u16(),
        height: from.u16(),
        pictureWidth: from.u16(),
        pictureHeight: from.u16(),
        scalePercent: from.u16(),
        rotation: from.u16(),
      };
    case FrameType.control:
      return {
        type: "control",
        control: ScreenControl.parse(JSON.parse(decodeText(from.rest()))),
      };
    default:
      return null;
  }
}

export type TouchPhase = "down" | "move" | "up" | "cancel";
/** The buttons of a phone, in the order of their numbers on the wire. */
export const DEVICE_BUTTONS = [
  "back",
  "home",
  "recents",
  "volume_up",
  "volume_down",
  "power",
  "rotate",
] as const;
export type DeviceButton = (typeof DEVICE_BUTTONS)[number];

export type ViewerFrame =
  /** The code is evdev, see keys.ts. */
  | { type: "key"; code: number; down: boolean }
  /** Buttons: 1 left, 2 middle, 4 right, 8 back, 16 forward. */
  | { type: "pointer"; x: number; y: number; buttons: number }
  /** 120 is one notch, down and right are positive. */
  | { type: "wheel"; dx: number; dy: number }
  | { type: "touch"; finger: number; phase: TouchPhase; x: number; y: number }
  | { type: "text"; text: string }
  | { type: "button"; button: DeviceButton; down: boolean }
  /** Lets go of every key, button and finger. */
  | { type: "release" }
  | { type: "setClipboard"; text: string }
  | { type: "setSize"; width: number; height: number; scalePercent: number }
  | { type: "viewer"; control: ViewerControl }
  /** Takes control, also from somebody else, or gives it back. */
  | { type: "wantControl"; take: boolean }
  /** Gives control to somebody from the list of people, or says no. */
  | { type: "answer"; person: number; give: boolean };

const touchPhases: TouchPhase[] = ["down", "move", "up", "cancel"];

const u16 = (value: number) => [(value >> 8) & 0xff, value & 0xff];
const encodeText = (text: string) => new TextEncoder().encode(text);
const decodeText = (bytes: Uint8Array) =>
  new TextDecoder("utf-8", { fatal: true }).decode(bytes);

/** Writes one message from a viewer. */
export function writeFrame(frame: ViewerFrame): Uint8Array<ArrayBuffer> {
  switch (frame.type) {
    case "key":
      return Uint8Array.of(
        FrameType.input,
        1,
        Number(frame.down),
        ...u16(frame.code),
      );
    case "pointer":
      return Uint8Array.of(
        FrameType.input,
        2,
        ...u16(frame.x),
        ...u16(frame.y),
        frame.buttons,
      );
    case "wheel":
      return Uint8Array.of(
        FrameType.input,
        3,
        ...u16(frame.dx),
        ...u16(frame.dy),
      );
    case "touch":
      return Uint8Array.of(
        FrameType.input,
        4,
        frame.finger,
        touchPhases.indexOf(frame.phase),
        ...u16(frame.x),
        ...u16(frame.y),
      );
    case "text":
      return withBytes([FrameType.input, 5], encodeText(frame.text));
    case "button":
      return Uint8Array.of(
        FrameType.input,
        6,
        DEVICE_BUTTONS.indexOf(frame.button) + 1,
        Number(frame.down),
      );
    case "release":
      return Uint8Array.of(FrameType.input, 7);
    case "setClipboard":
      return withBytes([FrameType.setClipboard], encodeText(frame.text));
    case "setSize":
      return Uint8Array.of(
        FrameType.setSize,
        ...u16(frame.width),
        ...u16(frame.height),
        ...u16(frame.scalePercent),
      );
    case "viewer":
      return withBytes(
        [FrameType.viewer],
        encodeText(JSON.stringify(frame.control)),
      );
    case "wantControl":
      return Uint8Array.of(FrameType.wantControl, Number(frame.take));
    case "answer":
      return Uint8Array.of(
        FrameType.answer,
        Number(frame.give),
        ...u16(frame.person >> 16),
        ...u16(frame.person & 0xffff),
      );
  }
}

/** Writes a control message. The server sends "access" with it. */
export function writeControl(control: ScreenControl): Uint8Array<ArrayBuffer> {
  return withBytes([FrameType.control], encodeText(JSON.stringify(control)));
}

function withBytes(
  head: number[],
  rest: Uint8Array<ArrayBuffer>,
): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(head.length + rest.length);
  out.set(head);
  out.set(rest, head.length);
  return out;
}
