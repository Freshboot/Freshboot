const RATE = 48;
/** How much sound waits. Playing starts once this much is there. */
const GOAL_MS = 60;
/** With more than this the sound is too late, so the oldest is dropped. */
const MOST_MS = 200;
/**
 * The clock of a machine and the one of the sound card are never the same, so
 * a fixed speed always runs dry or late. This much faster or slower is not heard.
 */
const MOST_BEND = 0.02;
/** How quickly the speed follows, for each round of 128 samples. */
const FOLLOW = 0.005;

const SIZE = 1 << 15;
const at = (list: Float32Array, index: number) => list[index & (SIZE - 1)] ?? 0;

/** Holds decoded sound until it is played, in one ring for each channel. */
export class SoundBuffer {
  gaps = 0;
  private readonly rings = [new Float32Array(SIZE), new Float32Array(SIZE)];
  /** Samples that came in and that were played, since the start. */
  private written = 0;
  private read = 0;
  private playing = false;
  /** The average of what waits, since it comes in pieces. */
  private level = GOAL_MS;

  get bufferedMs(): number {
    return (this.written - this.read) / RATE;
  }

  push(piece: Float32Array[]) {
    const length = Math.min(piece[0]?.length ?? 0, SIZE / 2);
    this.rings.forEach((ring, channel) => {
      const from = piece[channel] ?? piece[0];
      for (let i = 0; i < length; i++) {
        ring[(this.written + i) & (SIZE - 1)] = from?.[i] ?? 0;
      }
    });
    this.written += length;
    if (this.bufferedMs <= MOST_MS) return;
    this.read = this.written - GOAL_MS * RATE;
    this.level = GOAL_MS;
  }

  /** Fills the output, with silence when there is nothing to play. */
  pull(output: Float32Array[]) {
    if (!this.playing) {
      if (this.bufferedMs < GOAL_MS) return;
      this.playing = true;
      this.level = GOAL_MS;
    }
    this.level += (this.bufferedMs - this.level) * FOLLOW;
    const bend = (this.level / GOAL_MS - 1) * MOST_BEND;
    const speed = 1 + Math.max(-MOST_BEND, Math.min(bend, MOST_BEND));
    const wanted = output[0]?.length ?? 0;
    for (let i = 0; i < wanted; i++) {
      // The curve needs two more samples after this one.
      if (this.read + 2 >= this.written) {
        this.playing = false;
        this.gaps++;
        return;
      }
      const whole = Math.floor(this.read);
      output.forEach((channel, number) => {
        const ring = this.rings[number] ?? this.rings[0];
        if (ring) channel[i] = between(ring, whole, this.read - whole);
      });
      this.read += speed;
    }
  }
}

/** The value between two samples, on a curve through the four around it. */
function between(ring: Float32Array, whole: number, part: number): number {
  const before = at(ring, whole - 1);
  const from = at(ring, whole);
  const to = at(ring, whole + 1);
  const after = at(ring, whole + 2);
  const a = (to - before) / 2;
  const b = before - 2.5 * from + 2 * to - after / 2;
  const c = (after - before) / 2 + 1.5 * (from - to);
  return ((c * part + b) * part + a) * part + from;
}
