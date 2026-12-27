/**
 * Runs in the browser's sound thread. It keeps a small stock of sound, so
 * packets that arrive a bit late are not heard.
 */
import { SoundBuffer } from "./sound-buffer";

/** What the player tells about itself a few times a second. */
export interface SoundReport {
  bufferedMs: number;
  /** How often it ran dry. Silence of the machine counts too. */
  gaps: number;
  /** Loudest sample since the last report, from 0 to 1. */
  peak: number;
}

// The sound thread has names of its own, which the DOM types don't list.
declare const registerProcessor: (name: string, type: unknown) => void;
declare const AudioWorkletProcessor: new () => { readonly port: MessagePort };

/** One report every 100 rounds of 128 samples, about 270 ms. */
const REPORT_EVERY = 100;

class MachineSound extends AudioWorkletProcessor {
  private readonly buffer = new SoundBuffer();
  private rounds = 0;
  private peak = 0;

  constructor() {
    super();
    this.port.onmessage = ({ data }: MessageEvent<Float32Array[]>) =>
      this.buffer.push(data);
  }

  process(_inputs: Float32Array[][], [output]: Float32Array[][]): boolean {
    if (!output) return true;
    this.buffer.pull(output);
    for (const sample of output[0] ?? []) {
      this.peak = Math.max(this.peak, Math.abs(sample));
    }
    if (++this.rounds % REPORT_EVERY === 0) {
      const { bufferedMs, gaps } = this.buffer;
      this.port.postMessage({ bufferedMs, gaps, peak: this.peak });
      this.peak = 0;
    }
    return true;
  }
}

registerProcessor("machine-sound", MachineSound);
