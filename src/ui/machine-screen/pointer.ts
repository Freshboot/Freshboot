import type { ViewerFrame } from "@/types/screen-protocol";

export interface Point {
  x: number;
  y: number;
}

/** Browser and machine count the buttons in another order. */
export function buttonsOf(buttons: number): number {
  const [left, right, middle] = [buttons & 1, buttons & 2, buttons & 4];
  return left | (middle >> 1) | (right << 1) | (buttons & 24);
}

/** One notch of a wheel. */
const NOTCH = 120;
/** Browsers move a page by about this much for one notch. */
const PIXELS = 100;
const LINES = 3;
const MOST = NOTCH * 10;

/** Adds up small turns of a wheel or trackpad into whole numbers. */
export class Wheel {
  private x = 0;
  private y = 0;

  turn({
    deltaMode,
    deltaX,
    deltaY,
  }: Pick<WheelEvent, "deltaMode" | "deltaX" | "deltaY">) {
    const notch =
      deltaMode === WheelEvent.DOM_DELTA_PIXEL
        ? PIXELS
        : deltaMode === WheelEvent.DOM_DELTA_LINE
          ? LINES
          : 1 / 3;
    this.x += (deltaX / notch) * NOTCH;
    this.y += (deltaY / notch) * NOTCH;
  }

  /** What to send now. The rest stays for the next time. */
  take(): Extract<ViewerFrame, { type: "wheel" }> | null {
    const dx = limit(Math.trunc(this.x));
    const dy = limit(Math.trunc(this.y));
    if (dx === 0 && dy === 0) return null;
    // More than the limit is thrown away, or it would scroll on for long.
    this.x -= Math.trunc(this.x);
    this.y -= Math.trunc(this.y);
    return { type: "wheel", dx, dy };
  }
}

const limit = (value: number) => Math.max(-MOST, Math.min(value, MOST));
