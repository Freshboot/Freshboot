import { keyCodes } from "@/types/keys";
import type { ViewerFrame } from "@/types/screen-protocol";

/** Goes to the machine as it is, or waits until `hold` is over. */
type Send = (frame: ViewerFrame) => void;

type KeyPress = Pick<
  KeyboardEvent,
  | "code"
  | "key"
  | "timeStamp"
  | "ctrlKey"
  | "metaKey"
  | "shiftKey"
  | "altKey"
  | "getModifierState"
>;

const isApple = /mac|iphone|ipad/i.test(navigator.platform);

/** Windows sends a Ctrl key right before AltGr. Both are one key. */
const ALTGR_MS = 5;

/** Ctrl+Shift+F6 leaves the screen, since Tab goes to the machine. */
export const LEAVE_KEYS = ["Ctrl", "Shift", "F6"];

export function isLeaveKey(event: KeyPress): boolean {
  return (
    event.code === "F6" &&
    event.ctrlKey &&
    event.shiftKey &&
    !event.altKey &&
    !event.metaKey
  );
}

/** The browser gives a page the clipboard only for its own paste keys. */
export function isPaste(event: KeyPress, apple = isApple): boolean {
  if (event.code === "Insert") {
    return event.shiftKey && !event.ctrlKey && !event.altKey;
  }
  const isV = event.key.toLowerCase() === "v" || event.code === "KeyV";
  const command = apple ? event.metaKey : event.ctrlKey;
  return isV && command && !event.altKey;
}

/**
 * Sends keys by their place on the keyboard, so the layout inside the machine
 * decides what they type. Remembers what is down to let go of it.
 */
export class Keyboard {
  private readonly out: Send;
  private readonly apple: boolean;
  private readonly held = new Map<string, number>();
  private controlAt = -Infinity;
  /** What came while something had to happen first. */
  private waiting: ViewerFrame[] | null = null;
  private round = 0;

  constructor(out: Send, apple = isApple) {
    this.out = out;
    this.apple = apple;
  }

  /** False when it is not a key machines have, so the browser may use it. */
  down(event: KeyPress): boolean {
    const code = this.codeOf(event.code);
    if (code === undefined) return false;
    if (event.code === "ControlLeft") this.controlAt = event.timeStamp;
    if (
      event.code === "AltRight" &&
      event.key === "AltGraph" &&
      event.timeStamp - this.controlAt < ALTGR_MS
    ) {
      this.release("ControlLeft");
    }
    if (this.apple && this.neverComesUp(event)) {
      this.tap(code);
      return true;
    }
    this.held.set(event.code, code);
    this.send({ type: "key", code, down: true });
    return true;
  }

  up(event: Pick<KeyPress, "code">) {
    if (this.apple && event.code === "CapsLock") {
      this.tap(keyCodes.CapsLock as number);
      return;
    }
    this.release(event.code);
  }

  /** Presses keys together and lets go of them, like Ctrl+Alt+Del. */
  chord(names: readonly string[]) {
    const codes = names.flatMap((name) => keyCodes[name] ?? []);
    for (const code of codes) this.send({ type: "key", code, down: true });
    for (const code of codes.reverse()) {
      this.send({ type: "key", code, down: false });
    }
  }

  /** Puts something in line behind the keys, like text from a phone. */
  send(frame: ViewerFrame) {
    if (this.waiting) this.waiting.push(frame);
    else this.out(frame);
  }

  /** Keeps keys back until the work is done, so their order stays right. */
  async hold(work: Promise<unknown>) {
    if (this.waiting) return;
    const round = ++this.round;
    this.waiting = [];
    await work.catch(() => {});
    const { waiting } = this;
    if (this.round !== round || !waiting) return;
    this.waiting = null;
    for (const frame of waiting) this.out(frame);
  }

  /** Whether a key is down, on either side of the keyboard. */
  isDown(name: string): boolean {
    return this.held.has(`${name}Left`) || this.held.has(`${name}Right`);
  }

  /** Forgets presses that are kept back. Keys that come up still count. */
  dropWaiting() {
    if (this.waiting) {
      this.waiting = this.waiting.filter(
        (frame) => frame.type === "key" && !frame.down,
      );
    }
  }

  /** Forgets what is down. The caller tells the machine. */
  forget(): boolean {
    const any = this.held.size > 0;
    this.held.clear();
    this.waiting = null;
    return any;
  }

  private release(name: string) {
    const code = this.held.get(name);
    if (code === undefined) return;
    this.held.delete(name);
    this.send({ type: "key", code, down: false });
  }

  private tap(code: number) {
    this.send({ type: "key", code, down: true });
    this.send({ type: "key", code, down: false });
  }

  /**
   * A Mac doesn't say when a key comes up while Command is down, and says
   * only every second time that Caps Lock was pressed.
   */
  private neverComesUp({ code, metaKey }: KeyPress): boolean {
    return code === "CapsLock" || (metaKey && !/^Meta|Control/.test(code));
  }

  /** Command does on a Mac what Ctrl does in every machine. */
  private codeOf(name: string): number | undefined {
    return keyCodes[this.apple ? name.replace(/^Meta/, "Control") : name];
  }
}
