import fs from "node:fs";
import { describe, expect, it } from "vitest";
import { keyCodes } from "../../../types/keys.ts";
import {
  FrameType,
  mayPass,
  readFrame,
  ScreenControl,
  ViewerControl,
  writeControl,
  writeFrame,
  type ViewerFrame,
} from "../../../types/screen-protocol.ts";

interface Sample {
  name: string;
  hex: string;
  frame: Record<string, unknown>;
}

const readJson = (name: string) =>
  JSON.parse(
    fs.readFileSync(
      new URL(`../../../../protocol/${name}`, import.meta.url),
      "utf8",
    ),
  );
const frames: { machine: Sample[]; viewer: Sample[] } = readJson("frames.json");

const hexOf = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");
const bytesOf = (hex: string) => new Uint8Array(Buffer.from(hex, "hex"));

/** The samples hold bytes as hex text. */
const plain = (frame: unknown) =>
  JSON.parse(
    JSON.stringify(frame, (_, value) =>
      value instanceof Uint8Array ? hexOf(value) : value,
    ),
  );

describe("frames from a machine", () => {
  it.each(frames.machine)("$name", ({ hex, frame }) => {
    expect(plain(readFrame(bytesOf(hex)))).toEqual(frame);
  });

  it("are skipped when the type is not known", () => {
    expect(readFrame(Uint8Array.of(0x7f, 1, 2))).toBeNull();
    expect(readFrame(new Uint8Array())).toBeNull();
  });

  it("throw when they are cut short", () => {
    const tiles = frames.machine.find(({ name }) => name === "tiles");
    const bytes = bytesOf(tiles?.hex ?? "");
    for (let length = 1; length < bytes.length; length++) {
      expect(() => readFrame(bytes.subarray(0, length))).toThrow(RangeError);
    }
  });
});

describe("frames from a viewer", () => {
  it.each(frames.viewer)("$name", ({ hex, frame }) => {
    expect(hexOf(writeFrame(frame as unknown as ViewerFrame))).toBe(hex);
  });

  it("only pass when they are listed, and input only with control", () => {
    const passes = (inControl: boolean) =>
      Array.from({ length: 256 }, (_, type) => type).filter((type) =>
        mayPass(type, inControl),
      );
    expect(passes(false)).toEqual([FrameType.viewer]);
    expect(passes(true)).toEqual([
      FrameType.input,
      FrameType.setClipboard,
      FrameType.setSize,
      FrameType.viewer,
    ]);
    expect(mayPass(undefined, true)).toBe(false);
  });
});

it("reads back a control message the server writes", () => {
  const control = ScreenControl.parse({ type: "access", control: true });
  expect(readFrame(writeControl(control))).toEqual({
    type: "control",
    control,
  });
});

it("knows every viewer message of the samples", () => {
  const controls = frames.viewer.flatMap(({ frame }) => frame.control ?? []);
  expect(controls.length).toBeGreaterThan(0);
  for (const control of controls) {
    expect(ViewerControl.parse(control)).toEqual(control);
  }
});

it("has the same key table as the Go side", () => {
  expect(keyCodes).toEqual(readJson("keys.json"));
});
