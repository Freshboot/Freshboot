import type { Point } from "./pointer";

/** What fingers do to a machine with a mouse, and to the view. */
interface TouchActions {
  /** Places are on the page. Buttons as in the protocol. */
  point(at: Point, buttons: number): void;
  scroll(by: Point): void;
  zoom(factor: number, around: Point): void;
  /** Moves the view. False when all of it is visible, so it can't move. */
  pan(by: Point): boolean;
}

const LEFT = 1;
const RIGHT = 4;
const LONG_PRESS_MS = 500;
/** A finger that moved less than this stands still. */
const STILL = 10;
/** Two fingers this much closer or further apart are a pinch. */
const PINCH = 12;

type Doing =
  | "nothing"
  | "deciding"
  | "dragging"
  | "deciding-two"
  | "scrolling"
  | "zooming"
  /** Waits until every finger is gone. */
  | "over";

const middle = (a: Point, b: Point) => ({
  x: (a.x + b.x) / 2,
  y: (a.y + b.y) / 2,
});
const apart = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y);

/**
 * Fingers on a machine that has a mouse. A tap clicks, a long press is the
 * right button, one finger drags, two scroll or zoom.
 */
export class TouchMouse {
  private readonly to: TouchActions;
  private readonly fingers = new Map<number, Point>();
  private doing: Doing = "nothing";
  private start: Point = { x: 0, y: 0 };
  private spread = 0;
  private center: Point = { x: 0, y: 0 };
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(to: TouchActions) {
    this.to = to;
  }

  down(id: number, at: Point) {
    this.fingers.set(id, at);
    clearTimeout(this.timer);
    if (this.fingers.size === 1) {
      this.doing = "deciding";
      this.start = at;
      this.timer = setTimeout(() => {
        this.doing = "over";
        this.click(RIGHT);
      }, LONG_PRESS_MS);
      return;
    }
    if (this.doing === "dragging") this.to.point(this.start, 0);
    const [a, b] = this.fingers.values();
    if (this.fingers.size === 2 && this.doing !== "over" && a && b) {
      this.doing = "deciding-two";
      this.spread = apart(a, b);
      this.start = this.center = middle(a, b);
    } else {
      this.doing = "over";
    }
  }

  move(id: number, at: Point) {
    if (!this.fingers.has(id)) return;
    this.fingers.set(id, at);
    const [a, b] = this.fingers.values();
    if (this.doing === "deciding" && apart(this.start, at) > STILL) {
      clearTimeout(this.timer);
      this.doing = "dragging";
      this.to.point(this.start, 0);
      this.to.point(this.start, LEFT);
    }
    if (this.doing === "dragging") {
      this.start = at;
      return this.to.point(at, LEFT);
    }
    if (a && b) this.moveTwo(apart(a, b), middle(a, b));
  }

  up(id: number) {
    if (!this.fingers.delete(id)) return;
    clearTimeout(this.timer);
    if (this.doing === "deciding") this.click(LEFT);
    if (this.doing === "dragging") this.to.point(this.start, 0);
    this.doing = this.fingers.size === 0 ? "nothing" : "over";
  }

  /** The browser took the finger away, or the screen is left. */
  cancel() {
    clearTimeout(this.timer);
    if (this.doing === "dragging") this.to.point(this.start, 0);
    this.fingers.clear();
    this.doing = "nothing";
  }

  private moveTwo(spread: number, center: Point) {
    if (this.doing === "deciding-two") {
      if (Math.abs(spread - this.spread) > PINCH) {
        this.doing = "zooming";
        this.spread = spread;
      } else if (apart(center, this.start) > STILL) {
        this.doing = "scrolling";
        // The wheel turns where the pointer is.
        this.to.point(this.start, 0);
      } else {
        return;
      }
    }
    const by = { x: center.x - this.center.x, y: center.y - this.center.y };
    this.center = center;
    if (this.doing === "zooming") {
      this.to.zoom(spread / Math.max(this.spread, 1), center);
      this.to.pan(by);
      this.spread = spread;
    } else if (this.doing === "scrolling" && !this.to.pan(by)) {
      this.to.scroll({ x: -by.x, y: -by.y });
    }
  }

  private click(button: number) {
    this.to.point(this.start, 0);
    this.to.point(this.start, button);
    this.to.point(this.start, 0);
  }
}
