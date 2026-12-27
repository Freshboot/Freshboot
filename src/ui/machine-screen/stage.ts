import type { DeviceButton } from "@/types/screen-protocol";
import { drawCursor, setCursor } from "./cursor";
import { isLeaveKey, isPaste } from "./keyboard";
import {
  keepInside,
  NO_ZOOM,
  pixelAt,
  place,
  sizeFor,
  zoomAround,
  type Box,
  type Size,
} from "./placement";
import { buttonsOf, Wheel, type Point } from "./pointer";
import type { ScreenSession } from "./session";
import { TouchMouse } from "./touch";

/** Follows the space, follows with every pixel, or stays at one size. */
export type SizeChoice = "fit" | "fine" | Size;

/** Reads a choice of the size menu, like fit or 1280x720. */
export function toChoice(value: string): SizeChoice {
  if (value === "fit" || value === "fine") return value;
  const [width = 0, height = 0] = value.split("x").map(Number);
  return { width, height };
}

interface StageEvents {
  onLeave(): void;
  onFiles(files: File[]): void;
  onDragging(dragging: boolean): void;
  onZoomed(zoomed: boolean): void;
}

/** After this long without a change of the space, the machine gets its size. */
const RESIZED_MS = 300;
/** A browser that gives no text for its paste keys within this has none. */
const PASTE_MS = 120;
/** Page pixels per wheel step of a finger. */
const FINGER_NOTCH = 40;
const MOST_FINGERS = 10;

/**
 * One place on the page that shows a session: it puts the picture there, and
 * turns what happens there into input.
 */
export class Stage {
  private readonly session: ScreenSession;
  private readonly surface: HTMLElement;
  private readonly events: StageEvents;
  private readonly isPhone: boolean;
  private readonly over = new AbortController();
  private readonly leave: (() => void)[] = [];
  private readonly wheel = new Wheel();
  private readonly fingers = new Map<number, number>();
  private readonly touch: TouchMouse;
  private readonly watched = document.createElement("div");
  private zoom = NO_ZOOM;
  private box: Box | null = null;
  private choice: SizeChoice = "fit";
  private asked = "";
  private resized: ReturnType<typeof setTimeout> | undefined;
  private pasted: (() => void) | null = null;
  /** The clipboard as far as the machine and this page both know it. */
  private shared: string | null = null;
  private drawnCursor = "";
  private cursors = 0;
  /** The space is smaller for a moment, like over an on screen keyboard. */
  private frozen = false;

  constructor(
    session: ScreenSession,
    surface: HTMLElement,
    isPhone: boolean,
    events: StageEvents,
  ) {
    this.session = session;
    this.surface = surface;
    this.isPhone = isPhone;
    this.events = events;
    this.touch = new TouchMouse({
      point: (at, buttons) => this.point(at, buttons),
      scroll: ({ x, y }) => {
        this.wheel.turn({
          deltaMode: WheelEvent.DOM_DELTA_PIXEL,
          deltaX: (x / FINGER_NOTCH) * 100,
          deltaY: (y / FINGER_NOTCH) * 100,
        });
        this.turn();
      },
      zoom: (by, around) => this.zoomBy(by, around),
      pan: (by) => this.pan(by),
    });

    const { canvas } = session.painter;
    canvas.style.position = "absolute";
    canvas.style.pointerEvents = "none";
    // Under the line that shows where the keyboard is.
    canvas.style.zIndex = "-1";
    this.watched.style.position = "absolute";
    this.watched.style.pointerEvents = "none";
    this.watched.ariaHidden = "true";
    surface.append(canvas, this.watched);

    const sizes = new ResizeObserver(() => {
      this.lay();
      this.askForSize(RESIZED_MS);
    });
    sizes.observe(surface);
    this.leave.push(
      () => sizes.disconnect(),
      session.subscribe(() => this.changed()),
      session.pointerMoves.subscribe((at) => this.watch(at)),
      session.releases.subscribe(() => this.forget()),
      session.copies.subscribe((text) => void this.copied(text)),
    );
    this.listen();
    this.changed();
  }

  close() {
    this.over.abort();
    clearTimeout(this.resized);
    for (const stop of this.leave) stop();
    this.touch.cancel();
    this.session.releaseAll();
    this.session.painter.canvas.remove();
    this.watched.remove();
  }

  focus() {
    this.surface.focus({ preventScroll: true });
  }

  setSize(choice: SizeChoice) {
    this.choice = choice;
    this.asked = "";
    this.askForSize(0);
  }

  /** While true the machine keeps its size, whatever the space does. */
  freeze(frozen: boolean) {
    this.frozen = frozen;
    if (!frozen) this.askForSize(RESIZED_MS);
  }

  unzoom() {
    this.zoom = NO_ZOOM;
    this.events.onZoomed(false);
    this.lay();
  }

  button(button: DeviceButton) {
    this.session.input({ type: "button", button, down: true });
    this.session.input({ type: "button", button, down: false });
  }

  private changed() {
    const { control, size } = this.session.getState();
    this.lay();
    this.showCursor();
    if (control && size) this.askForSize(0);
    if (!control) this.asked = "";
  }

  // The picture.

  private get space(): Size {
    const { clientWidth: width, clientHeight: height } = this.surface;
    return { width, height };
  }

  private lay() {
    const { size } = this.session.getState();
    const { space } = this;
    if (!size || !space.width || !space.height) return;
    // The machine's own size gives the shape, since small pictures round it.
    const lay = () => place(space, size, devicePixelRatio, this.zoom);
    this.zoom = keepInside(this.zoom, space, lay());
    const box = (this.box = lay());
    const { style } = this.session.painter.canvas;
    style.left = `${box.left}px`;
    style.top = `${box.top}px`;
    style.width = `${box.width}px`;
    style.height = `${box.height}px`;
    style.imageRendering = box.exact ? "pixelated" : "auto";
    this.showCursor();
  }

  private zoomBy(by: number, around: Point) {
    const rect = this.surface.getBoundingClientRect();
    const at = { x: around.x - rect.left, y: around.y - rect.top };
    this.zoom = zoomAround(this.zoom, by, at, this.space);
    this.events.onZoomed(this.zoom.factor > 1);
    this.lay();
  }

  private pan(by: Point): boolean {
    if (this.zoom.factor === 1) return false;
    this.zoom = {
      ...this.zoom,
      x: this.zoom.x + by.x,
      y: this.zoom.y + by.y,
    };
    this.lay();
    return true;
  }

  private askForSize(wait: number) {
    clearTimeout(this.resized);
    this.resized = setTimeout(() => {
      const { control, size } = this.session.getState();
      const { space, choice } = this;
      if (this.isPhone || this.frozen || !control || !size) return;
      if (!space.width || !space.height) return;
      const wanted =
        typeof choice === "string"
          ? sizeFor(space, devicePixelRatio, choice === "fine")
          : { ...choice, scalePercent: 100 };
      const asked = JSON.stringify(wanted);
      if (asked === this.asked) return;
      this.asked = asked;
      this.session.input({ type: "setSize", ...wanted });
    }, wait);
  }

  // The pointer.

  private showCursor() {
    const { control, pointer, size } = this.session.getState();
    const { box, surface } = this;
    const own = control && !this.isPhone;
    this.watched.hidden = own || !this.watched.hasChildNodes();
    const scale = box && size ? box.width / size.width : 1;
    const key = [own, scale, devicePixelRatio, this.numberOf(pointer)].join();
    if (key === this.drawnCursor) return;
    this.drawnCursor = key;
    if (!own || pointer?.kind !== "shape") {
      const none = own && pointer?.kind === "hidden";
      surface.style.cursor = none ? "none" : "default";
    }
    if (pointer?.kind !== "shape") {
      this.watched.replaceChildren();
      this.watched.hidden = true;
      return;
    }
    const isWanted = () => this.drawnCursor === key;
    if (own) {
      void setCursor(surface, pointer, scale, devicePixelRatio, isWanted);
      return;
    }
    void drawCursor(pointer, scale, devicePixelRatio).then((drawn) => {
      if (!drawn || !isWanted()) return;
      const { image } = drawn;
      image.style.display = "block";
      image.style.width = `${pointer.width * drawn.scale}px`;
      image.style.marginLeft = `${-pointer.hotX * drawn.scale}px`;
      image.style.marginTop = `${-pointer.hotY * drawn.scale}px`;
      this.watched.replaceChildren(image);
    });
  }

  private lastPointer: unknown = null;
  /** Every shape that came gets a number, so it is drawn once. */
  private numberOf(pointer: unknown): number {
    if (pointer !== this.lastPointer) this.cursors++;
    this.lastPointer = pointer;
    return this.cursors;
  }

  /** Someone else moves it, or this browser on a phone. */
  private watch({ x, y }: Point) {
    const { control, size } = this.session.getState();
    if (!this.box || !size || (control && !this.isPhone)) return;
    const scale = this.box.width / size.width;
    this.watched.hidden = this.isPhone;
    this.watched.style.left = `${this.box.left + x * scale}px`;
    this.watched.style.top = `${this.box.top + y * scale}px`;
  }

  private at(point: Point): Point | null {
    const { size } = this.session.getState();
    if (!this.box || !size) return null;
    const rect = this.surface.getBoundingClientRect();
    return pixelAt(
      { x: point.x - rect.left, y: point.y - rect.top },
      this.box,
      size,
    );
  }

  private point(place: Point, buttons: number) {
    const at = this.at(place);
    if (!at) return;
    this.session.input({ type: "pointer", ...at, buttons });
  }

  private turn() {
    const frame = this.wheel.take();
    if (frame) this.session.input(frame);
  }

  private finger(
    event: PointerEvent,
    phase: "down" | "move" | "up" | "cancel",
  ) {
    let finger = this.fingers.get(event.pointerId);
    if (phase === "down") {
      const used = new Set(this.fingers.values());
      finger = 0;
      while (used.has(finger)) finger++;
      if (finger >= MOST_FINGERS) return;
      this.fingers.set(event.pointerId, finger);
    }
    const at = this.at({ x: event.clientX, y: event.clientY });
    if (finger === undefined || !at) return;
    if (phase === "up" || phase === "cancel") {
      this.fingers.delete(event.pointerId);
    }
    this.session.input({ type: "touch", finger, phase, ...at });
  }

  /** Everything was let go of, so what still comes up is no news. */
  private forget() {
    this.fingers.clear();
    this.touch.cancel();
    this.pasted?.();
  }

  private pointer(event: PointerEvent) {
    const { type, pointerType, pointerId } = event;
    const at = { x: event.clientX, y: event.clientY };
    if (type === "pointerdown") {
      this.focus();
      const { control, by, mayControl } = this.session.getState();
      if (!control) {
        // Never takes it away from somebody just by a click.
        if (!by && mayControl) this.session.takeControl();
        return;
      }
      this.surface.setPointerCapture(pointerId);
      void this.giveCopied();
    }
    if (this.isPhone) {
      if (type === "pointerdown") {
        if (event.button === 0) this.finger(event, "down");
      } else if (type === "pointermove") this.finger(event, "move");
      else this.finger(event, type === "pointerup" ? "up" : "cancel");
      return;
    }
    if (pointerType !== "touch") {
      return this.point(at, buttonsOf(event.buttons));
    }
    if (type === "pointerdown") this.touch.down(pointerId, at);
    else if (type === "pointermove") this.touch.move(pointerId, at);
    else if (type === "pointerup") this.touch.up(pointerId);
    else this.touch.cancel();
  }

  // Events of the page.

  private listen() {
    const { surface, session } = this;
    const { signal } = this.over;
    const on = <K extends keyof HTMLElementEventMap>(
      names: K[],
      listener: (event: HTMLElementEventMap[K]) => void,
    ) => {
      for (const name of names) {
        surface.addEventListener(name, listener, { signal, passive: false });
      }
    };
    on(["pointerdown", "pointermove", "pointerup", "pointercancel"], (event) =>
      this.pointer(event as PointerEvent),
    );
    // Middle scrolling, going back, menus and marking text are for the machine.
    on(["mousedown", "mouseup", "auxclick", "contextmenu"], (event) =>
      event.preventDefault(),
    );
    on(["wheel"], (event) => {
      const wheel = event as WheelEvent;
      wheel.preventDefault();
      // Browsers say that a pinch on a trackpad is a wheel with Ctrl.
      if (wheel.ctrlKey && !session.keyboard.isDown("Control")) {
        const by = Math.exp(-wheel.deltaY / 100);
        return this.zoomBy(by, { x: wheel.clientX, y: wheel.clientY });
      }
      this.wheel.turn(wheel);
      this.turn();
    });
    on(["keydown"], (event) => this.keyDown(event as KeyboardEvent));
    on(["blur"], () => session.releaseAll());
    window.addEventListener("blur", () => session.releaseAll(), { signal });
    window.addEventListener(
      "keyup",
      (event) => {
        session.keyboard.up(event);
        if (document.activeElement === surface) event.preventDefault();
      },
      { signal, capture: true },
    );
    // Safari only gives the text when a page says that it wants it.
    for (const name of ["beforepaste", "paste"]) {
      document.addEventListener(
        name,
        (event) => {
          if (document.activeElement !== surface) return;
          event.preventDefault();
          if (name === "paste") this.paste(event as ClipboardEvent);
        },
        { signal, capture: true },
      );
    }
    on(["dragenter", "dragover", "dragleave", "drop"], (event) => {
      const { type, dataTransfer } = event as DragEvent;
      if (!dataTransfer?.types.includes("Files")) return;
      event.preventDefault();
      this.events.onDragging(type === "dragenter" || type === "dragover");
      if (type === "drop") this.give(dataTransfer.files);
    });
  }

  private keyDown(event: KeyboardEvent) {
    const { session } = this;
    if (isLeaveKey(event)) {
      event.preventDefault();
      event.stopPropagation();
      session.releaseAll();
      return this.events.onLeave();
    }
    if (!session.getState().control) return;
    const paste = !event.repeat && isPaste(event);
    // Its text comes with the paste event right after this one.
    if (paste) void session.keyboard.hold(this.waitForPaste());
    if (!session.keyboard.down(event)) return;
    event.stopPropagation();
    if (!paste) event.preventDefault();
    void this.giveCopied();
  }

  // The clipboard.

  private waitForPaste(): Promise<void> {
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.pasted = null;
        resolve();
      };
      const timer = setTimeout(done, PASTE_MS);
      this.pasted = done;
    });
  }

  private paste({ clipboardData }: ClipboardEvent) {
    const { control } = this.session.getState();
    if (control && clipboardData?.files.length) {
      this.give(clipboardData.files);
      // The machine has no such file yet, so its paste would be another one.
      this.session.keyboard.dropWaiting();
    } else if (control) {
      const text = clipboardData?.getData("text/plain") ?? "";
      if (text && text !== this.shared && this.session.setClipboard(text)) {
        this.shared = text;
      }
    }
    this.pasted?.();
  }

  private give(files: FileList) {
    if (this.session.getState().control && files.length > 0) {
      this.events.onFiles([...files]);
    }
  }

  private toCopy: string | null = null;

  /** The machine copied something. */
  private async copied(text: string) {
    if (!this.session.getState().control || text === this.shared) return;
    this.toCopy = text;
    // Most browsers want a click or a key first, and HTTP has no clipboard.
    if (navigator.userActivation?.isActive) await this.giveCopied();
  }

  private async giveCopied() {
    const text = this.toCopy;
    if (text === null || !navigator.clipboard) return;
    try {
      await navigator.clipboard.writeText(text);
      this.shared = text;
      if (this.toCopy === text) this.toCopy = null;
    } catch {
      // Not allowed. The text can still be copied by hand.
    }
  }
}
