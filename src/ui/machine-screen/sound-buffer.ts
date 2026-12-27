const RATE = 48;
/** Playing starts once this much is there. */
const START_MS = 60;
/** With more than this the sound is too late, so the oldest is dropped. */
const MOST_MS = 200;

/** Holds decoded sound until it is played. Each piece has a list per channel. */
export class SoundBuffer {
  gaps = 0;
  private readonly pieces: Float32Array[][] = [];
  /** Samples of the first piece that were played. */
  private played = 0;
  private samples = 0;
  private playing = false;

  get bufferedMs(): number {
    return this.samples / RATE;
  }

  push(piece: Float32Array[]) {
    this.pieces.push(piece);
    this.samples += piece[0]?.length ?? 0;
    if (this.bufferedMs <= MOST_MS) return;
    while (this.bufferedMs > START_MS && this.pieces.length > 1) this.drop();
  }

  /** Fills the output, with silence when there is nothing to play. */
  pull(output: Float32Array[]) {
    const wanted = output[0]?.length ?? 0;
    if (!this.playing) {
      if (this.bufferedMs < START_MS) return;
      this.playing = true;
    }
    let at = 0;
    while (at < wanted) {
      const [piece] = this.pieces;
      if (!piece) {
        this.playing = false;
        this.gaps++;
        return;
      }
      const length = piece[0]?.length ?? 0;
      const count = Math.min(wanted - at, length - this.played);
      output.forEach((channel, number) => {
        const from = piece[number] ?? piece[0];
        if (from) {
          channel.set(from.subarray(this.played, this.played + count), at);
        }
      });
      at += count;
      this.played += count;
      this.samples -= count;
      if (this.played >= length) {
        this.pieces.shift();
        this.played = 0;
      }
    }
  }

  private drop() {
    const [piece] = this.pieces.splice(0, 1);
    this.samples -= (piece?.[0]?.length ?? 0) - this.played;
    this.played = 0;
  }
}
