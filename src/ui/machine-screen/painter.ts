import type { ScreenFrame } from "@/types/screen-protocol";
import { VideoStream } from "./video";

type Frame<T extends ScreenFrame["type"]> = Extract<ScreenFrame, { type: T }>;

/** Larger pictures are refused, no machine has them. */
const MAX_PIXELS = 7680 * 4320;

/** One picture, or a new size, waiting for its turn. */
interface Step {
  ready: boolean;
  /** Draws it. Nothing to draw is fine too. */
  run: () => void;
  /** Lets go of what was decoded for it. */
  free?: () => void;
  sequence?: number;
  arrived: number;
}

interface PainterEvents {
  /** This picture is on the canvas now. */
  onDrawn(sequence: number): void;
  /** Something was lost, the whole picture is needed again. */
  onHole(): void;
  /** This browser can't keep up with video or can't decode it. */
  onVideoFailed(): void;
}

const mime = { jpeg: "image/jpeg", png: "image/png", webp: "image/webp" };

/**
 * Puts tiles and video on one canvas, in the order they were sent. Each
 * picture is drawn the moment it is decoded and everything before it is drawn.
 * Decoding happens outside the main thread, in the browser.
 */
export class Painter {
  readonly canvas = document.createElement("canvas");
  /** Pictures drawn so far. */
  pictures = 0;
  /** Milliseconds from the last picture's arrival to the canvas. */
  drawMs = 0;

  private readonly context: CanvasRenderingContext2D;
  private readonly events: PainterEvents;
  private readonly steps: Step[] = [];
  private video: VideoStream | null = null;
  /** Tiles of a picture that comes in several messages. */
  private open: { step: Step; tiles: Promise<Drawable[]>[] } | null = null;

  constructor(events: PainterEvents) {
    this.events = events;
    const context = this.canvas.getContext("2d", { alpha: false });
    if (!context) throw new Error("This browser has no canvas");
    this.context = context;
  }

  /** The canvas changes size with the first picture that has it, not before. */
  size({ pictureWidth: width, pictureHeight: height }: Frame<"size">) {
    if (width * height > MAX_PIXELS || width === 0 || height === 0) {
      throw new RangeError("the picture has an impossible size");
    }
    this.add({
      ready: true,
      run: () => {
        this.next = { width, height };
      },
    });
  }
  private next: { width: number; height: number } | null = null;

  /** Another way of sending begins. What is still decoding is finished. */
  mode(codec: string | null) {
    this.video?.finish();
    this.video = codec
      ? new VideoStream(codec, {
          onHole: this.events.onHole,
          onFailed: this.events.onVideoFailed,
        })
      : null;
  }

  tiles({ sequence, tiles, more }: Frame<"tiles">) {
    if (this.open && this.open.step.sequence !== sequence) {
      // The rest never came.
      this.open.step.ready = true;
      this.open = null;
      this.events.onHole();
    }
    this.open ??= {
      step: this.add({ ready: false, sequence, run: () => {} }),
      tiles: [],
    };
    const { open } = this;
    open.tiles.push(
      Promise.all(
        tiles.map(async ({ x, y, format, data }) => ({
          x,
          y,
          image: await createImageBitmap(
            new Blob([data as Uint8Array<ArrayBuffer>], { type: mime[format] }),
            { colorSpaceConversion: "none" },
          ),
        })),
      ),
    );
    if (more) return;
    this.open = null;
    void Promise.all(open.tiles).then(
      (parts) => {
        const all = parts.flat();
        open.step.free = () => all.forEach(({ image }) => image.close());
        open.step.run = () =>
          all.forEach(({ x, y, image }) => this.context.drawImage(image, x, y));
        this.done(open.step);
      },
      () => {
        this.done(open.step);
        this.events.onHole();
      },
    );
  }

  videoPicture(frame: Frame<"video">) {
    const { sequence, x, y, width, height } = frame;
    const step = this.add({ ready: false, sequence, run: () => {} });
    if (!this.video) return this.done(step);
    this.video.decode(frame, (picture) => {
      if (picture) {
        step.free = () => picture.close();
        step.run = () => {
          if (width > 0 && height > 0) {
            this.context.drawImage(
              picture,
              x,
              y,
              width,
              height,
              x,
              y,
              width,
              height,
            );
          }
        };
      }
      this.done(step);
    });
  }

  /** Forgets everything on its way, before a new start. The canvas stays. */
  reset() {
    this.video?.close();
    this.video = null;
    this.open = null;
    for (const step of this.steps.splice(0)) step.free?.();
  }

  private add(step: Omit<Step, "arrived">): Step {
    const added = { ...step, arrived: performance.now() };
    this.steps.push(added);
    if (added.ready) this.draw();
    return added;
  }

  private done(step: Step) {
    step.ready = true;
    if (!this.steps.includes(step)) return step.free?.();
    this.draw();
  }

  private draw() {
    while (this.steps[0]?.ready) {
      const step = this.steps.shift() as Step;
      if (step.sequence !== undefined && this.next) {
        const { width, height } = this.next;
        this.next = null;
        // Setting it clears the canvas, even when it stays the same.
        if (this.canvas.width !== width) this.canvas.width = width;
        if (this.canvas.height !== height) this.canvas.height = height;
      }
      step.run();
      step.free?.();
      if (step.sequence === undefined) continue;
      this.pictures++;
      this.drawMs = performance.now() - step.arrived;
      this.events.onDrawn(step.sequence);
    }
  }
}

interface Drawable {
  x: number;
  y: number;
  image: ImageBitmap;
}
