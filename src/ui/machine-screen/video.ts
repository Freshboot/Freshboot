import type { ScreenFrame } from "@/types/screen-protocol";

type VideoMessage = Extract<ScreenFrame, { type: "video" }>;

interface VideoEvents {
  /** Pictures were lost, a new key frame is needed. */
  onHole(): void;
  /** Video does not work here. */
  onFailed(): void;
}

/** This many pictures waiting for the decoder is too slow, about 250 ms. */
const TOO_MANY = 8;
/** How often that may happen within SLOW_FOR_MS. */
const SLOW_TIMES = 3;
const SLOW_FOR_MS = 30_000;
/** A decoder that says nothing for this long is stuck. */
const STUCK_MS = 2000;

/** Sizes and levels differ, but who can do this one can do what hosts send. */
const PROBE = "avc1.42c028";

let supported: Promise<boolean> | undefined;

/**
 * Whether this browser can show video. The decoder only exists on HTTPS and
 * localhost, and not every browser that has one knows H.264.
 */
export function canShowVideo(): Promise<boolean> {
  supported ??= (async () => {
    if (!window.isSecureContext || !("VideoDecoder" in window)) return false;
    try {
      const config = { codec: PROBE, optimizeForLatency: true };
      return !!(await VideoDecoder.isConfigSupported(config)).supported;
    } catch {
      return false;
    }
  })();
  return supported;
}

interface Waiting {
  stamp: number;
  since: number;
  /** Gets the picture, or null when there is none. */
  done: (picture: VideoFrame | null) => void;
}

/** Decodes the H.264 between two `mode` messages. */
export class VideoStream {
  private readonly codec: string;
  private readonly events: VideoEvents;
  private readonly waiting: Waiting[] = [];
  private decoder: VideoDecoder | null = null;
  private needsKey = true;
  private errors = 0;
  private slow: number[] = [];
  private failed = false;
  private stamp = 0;
  private readonly watch: ReturnType<typeof setInterval>;

  constructor(codec: string, events: VideoEvents) {
    this.codec = codec;
    this.events = events;
    this.watch = setInterval(() => {
      const [first] = this.waiting;
      if (first && performance.now() - first.since > STUCK_MS) this.fail();
    }, STUCK_MS / 2);
  }

  decode({ keyFrame, data }: VideoMessage, done: Waiting["done"]) {
    if (this.failed || (this.needsKey && !keyFrame)) return done(null);
    this.decoder ??= this.start();
    if (!this.decoder) return done(null);
    this.needsKey = false;
    const now = performance.now();
    const stamp = ++this.stamp;
    this.waiting.push({ stamp, since: now, done });
    try {
      this.decoder.decode(
        new EncodedVideoChunk({
          type: keyFrame ? "key" : "delta",
          timestamp: stamp,
          data: data as Uint8Array<ArrayBuffer>,
        }),
      );
    } catch {
      this.broke();
    }
    if (this.waiting.length > TOO_MANY) this.wasSlow(now);
  }

  /** Nothing more comes, but what is there is still shown. */
  finish() {
    clearInterval(this.watch);
    const { decoder } = this;
    if (decoder?.state !== "configured") return this.close();
    // Whichever is first. A stuck decoder never ends its flush.
    const timer = setTimeout(() => this.close(), STUCK_MS);
    const end = () => {
      clearTimeout(timer);
      this.close();
    };
    decoder.flush().then(end, end);
  }

  close() {
    clearInterval(this.watch);
    this.failed = true;
    this.stop();
  }

  private start(): VideoDecoder | null {
    const decoder = new VideoDecoder({
      output: (picture) => this.show(picture),
      error: () => {
        if (this.decoder === decoder) this.broke();
      },
    });
    try {
      decoder.configure({ codec: this.codec, optimizeForLatency: true });
      return decoder;
    } catch {
      this.fail();
      return null;
    }
  }

  private show(picture: VideoFrame) {
    let lost = false;
    while (this.waiting[0] && this.waiting[0].stamp < picture.timestamp) {
      this.waiting.shift()?.done(null);
      lost = true;
    }
    const [first] = this.waiting;
    if (first?.stamp === picture.timestamp) {
      this.waiting.shift();
      first.done(picture);
    } else {
      picture.close();
    }
    if (lost) this.events.onHole();
  }

  private stop() {
    const { decoder } = this;
    this.decoder = null;
    this.needsKey = true;
    if (decoder && decoder.state !== "closed") decoder.close();
    for (const { done } of this.waiting.splice(0)) done(null);
  }

  /** The first error may be a damaged picture, the second one is a pattern. */
  private broke() {
    if (this.failed) return;
    if (++this.errors > 1) return this.fail();
    this.stop();
    this.events.onHole();
  }

  private wasSlow(now: number) {
    const last = this.slow.at(-1);
    if (last !== undefined && now - last < 1000) return;
    this.slow = this.slow.filter((at) => now - at < SLOW_FOR_MS);
    this.slow.push(now);
    if (this.slow.length >= SLOW_TIMES) this.fail();
  }

  private fail() {
    if (this.failed) return;
    this.close();
    this.events.onFailed();
  }
}
