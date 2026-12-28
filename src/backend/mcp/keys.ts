import { keyCodes } from "../../types/keys.ts";
import type { DEVICE_BUTTONS } from "../../types/screen-protocol.ts";
import { Problem } from "../http/errors.ts";

type KeyEvent = { type: "key"; key: string; action: "press" | "down" | "up" };
type ButtonEvent = { type: "button"; name: (typeof DEVICE_BUTTONS)[number] };

/** Names people and models use, next to the KeyboardEvent.code names. */
const names: Record<string, string> = {
  ctrl: "ControlLeft",
  control: "ControlLeft",
  shift: "ShiftLeft",
  alt: "AltLeft",
  option: "AltLeft",
  altgr: "AltRight",
  win: "MetaLeft",
  windows: "MetaLeft",
  super: "MetaLeft",
  meta: "MetaLeft",
  cmd: "MetaLeft",
  enter: "Enter",
  return: "Enter",
  esc: "Escape",
  del: "Delete",
  ins: "Insert",
  up: "ArrowUp",
  down: "ArrowDown",
  left: "ArrowLeft",
  right: "ArrowRight",
  pgup: "PageUp",
  pgdn: "PageDown",
  menu: "ContextMenu",
  "-": "Minus",
  "=": "Equal",
  "+": "Equal",
  "[": "BracketLeft",
  "]": "BracketRight",
  ";": "Semicolon",
  "'": "Quote",
  "`": "Backquote",
  "\\": "Backslash",
  ",": "Comma",
  ".": "Period",
  "/": "Slash",
};
for (const code of Object.keys(keyCodes)) names[code.toLowerCase()] = code;
for (const letter of "abcdefghijklmnopqrstuvwxyz") {
  names[letter] = `Key${letter.toUpperCase()}`;
}
for (const digit of "0123456789") names[digit] = `Digit${digit}`;

/** Buttons of phones and tablets. */
const buttons: Record<string, ButtonEvent["name"]> = {
  back: "back",
  home: "home",
  recents: "recents",
  volume_up: "volume_up",
  volume_down: "volume_down",
  power: "power",
  rotate: "rotate",
};

/**
 * The events for one entry like "enter" or "ctrl+shift+t". On a phone "back"
 * and "home" are its buttons.
 */
export function keyEvents(
  combo: string,
  phone: boolean,
): (KeyEvent | ButtonEvent)[] {
  const lower = combo.trim().toLowerCase();
  const button = buttons[lower];
  if (phone && button) return [{ type: "button", name: button }];
  // "+" alone and "ctrl++" name the key itself.
  const parts = lower === "+" ? ["+"] : lower.replace(/\+\+$/, "+=").split("+");
  const codes = parts.map((part) => {
    const code = names[part.trim()];
    if (!code) {
      throw new Problem(
        "bad_request",
        `There is no key ${JSON.stringify(part)}. Use names like enter, tab, esc, f5, ctrl, alt, shift, win, up or a letter`,
      );
    }
    return code;
  });
  const key = codes.pop() as string;
  return [
    ...codes.map((one) => ({
      type: "key" as const,
      key: one,
      action: "down" as const,
    })),
    { type: "key", key, action: "press" },
    ...codes.reverse().map((one) => ({
      type: "key" as const,
      key: one,
      action: "up" as const,
    })),
  ];
}
