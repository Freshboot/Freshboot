import { beforeEach, describe, expect, it } from "vitest";
import { isLeaveKey, isPaste, Keyboard } from "@/machine-screen/keyboard";
import { keyCodes } from "@/types/keys";
import type { ViewerFrame } from "@/types/screen-protocol";

const names = new Map(
  Object.entries(keyCodes).map(([name, code]) => [code, name]),
);
let sent: string[];
const out = (frame: ViewerFrame) => {
  if (frame.type === "key") {
    sent.push(`${frame.down ? "+" : "-"}${names.get(frame.code)}`);
  } else if (frame.type === "text") {
    sent.push(frame.text);
  }
};
const press = (code: string, init: KeyboardEventInit = {}) =>
  new KeyboardEvent("keydown", { code, ...init });

beforeEach(() => {
  sent = [];
});

describe("Keyboard", () => {
  it("sends keys by their place and leaves unknown ones alone", () => {
    const keyboard = new Keyboard(out, false);
    expect(keyboard.down(press("KeyZ", { key: "y" }))).toBe(true);
    keyboard.up(press("KeyZ"));
    expect(keyboard.down(press("NoSuchKey"))).toBe(false);
    expect(sent).toEqual(["+KeyZ", "-KeyZ"]);
  });

  it("sends nothing for a key that comes up after everything was let go", () => {
    const keyboard = new Keyboard(out, false);
    keyboard.down(press("ShiftLeft"));
    expect(keyboard.isDown("Shift")).toBe(true);
    keyboard.forget();
    keyboard.up(press("ShiftLeft"));
    expect(sent).toEqual(["+ShiftLeft"]);
  });

  it("drops the Ctrl that Windows adds to AltGr", () => {
    const keyboard = new Keyboard(out, false);
    const control = press("ControlLeft");
    const altGr = press("AltRight", { key: "AltGraph" });
    for (const event of [control, altGr]) {
      Object.defineProperty(event, "timeStamp", { value: 100 });
      keyboard.down(event);
    }
    expect(sent).toEqual(["+ControlLeft", "-ControlLeft", "+AltRight"]);
  });

  it("makes Command Ctrl and never leaves a key down under it", () => {
    const keyboard = new Keyboard(out, true);
    keyboard.down(press("MetaLeft", { metaKey: true }));
    keyboard.down(press("KeyC", { metaKey: true }));
    keyboard.up(press("MetaLeft"));
    expect(sent).toEqual(["+ControlLeft", "+KeyC", "-KeyC", "-ControlLeft"]);
  });

  it("presses keys together and lets go in the other order", () => {
    new Keyboard(out).chord(["ControlLeft", "AltLeft", "Delete"]);
    expect(sent).toEqual([
      "+ControlLeft",
      "+AltLeft",
      "+Delete",
      "-Delete",
      "-AltLeft",
      "-ControlLeft",
    ]);
  });

  it("keeps the order while something has to happen first", async () => {
    const keyboard = new Keyboard(out, false);
    let done = () => {};
    const held = keyboard.hold(new Promise<void>((next) => (done = next)));
    keyboard.down(press("KeyV"));
    keyboard.send({ type: "text", text: "é" });
    expect(sent).toEqual([]);
    done();
    await held;
    expect(sent).toEqual(["+KeyV", "é"]);
  });

  it("can drop held back presses, but not keys that come up", async () => {
    const keyboard = new Keyboard(out, false);
    keyboard.down(press("ControlLeft"));
    let done = () => {};
    const held = keyboard.hold(new Promise<void>((next) => (done = next)));
    keyboard.down(press("KeyV"));
    keyboard.up(press("ControlLeft"));
    keyboard.dropWaiting();
    done();
    await held;
    expect(sent).toEqual(["+ControlLeft", "-ControlLeft"]);
  });
});

it("knows the keys that mean something here", () => {
  const held = { ctrlKey: true, shiftKey: true };
  expect(isLeaveKey(press("F6", held))).toBe(true);
  expect(isLeaveKey(press("F6"))).toBe(false);
  expect(isPaste(press("KeyV", { ctrlKey: true, key: "v" }), false)).toBe(true);
  expect(isPaste(press("KeyV", { metaKey: true, key: "v" }), true)).toBe(true);
  expect(isPaste(press("Insert", { shiftKey: true }), false)).toBe(true);
  expect(isPaste(press("KeyV", { key: "v" }), false)).toBe(false);
});
