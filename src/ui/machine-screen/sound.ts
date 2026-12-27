import workletUrl from "./sound-worklet?worker&url";
import type { SoundReport } from "./sound-worklet";

const SAMPLE_RATE = 48_000;
const CHANNELS = 2;

/** The start of an Opus file. Not every browser decodes without it. */
const OPUS_HEAD = Uint8Array.of(
  ...new TextEncoder().encode("OpusHead"),
  1, // version
  CHANNELS,
  ...[0, 0], // nothing to skip
  ...[0x80, 0xbb, 0, 0], // 48000, smallest byte first
  ...[0, 0], // no change of the volume
  0, // one stream
);

/** Decoding sound and playing it in pieces both need HTTPS or localhost. */
export function canPlaySound(): boolean {
  return (
    window.isSecureContext &&
    "AudioDecoder" in window &&
    "AudioWorkletNode" in window
  );
}

/** Plays the sound of one machine. Start it from a click, or it stays silent. */
export class Sound {
  /** What the player said last, for the numbers on the screen. */
  report: SoundReport = { bufferedMs: 0, gaps: 0, peak: 0 };

  private readonly context = new AudioContext({
    sampleRate: SAMPLE_RATE,
    latencyHint: "interactive",
  });
  private readonly volume = this.context.createGain();
  private node: AudioWorkletNode | null = null;
  private decoder: AudioDecoder | null = null;
  private closed = false;

  constructor(volume: number) {
    this.setVolume(volume);
    this.volume.connect(this.context.destination);
  }

  async start(): Promise<void> {
    // In the click that asked for it. The answer only comes once it plays.
    void this.context.resume();
    await this.context.audioWorklet.addModule(workletUrl);
    if (this.closed) return;
    this.node = new AudioWorkletNode(this.context, "machine-sound", {
      numberOfInputs: 0,
      outputChannelCount: [CHANNELS],
    });
    this.node.port.onmessage = ({ data }: MessageEvent<SoundReport>) => {
      this.report = data;
    };
    this.node.connect(this.volume);
  }

  /** From 0 to 1. Ears hear loudness in steps, so it is squared. */
  setVolume(volume: number) {
    this.volume.gain.value = volume * volume;
  }

  play(time: number, packet: Uint8Array) {
    if (!this.node) return;
    if (this.context.state === "suspended") void this.context.resume();
    try {
      if (this.decoder?.state !== "configured") this.decoder = this.decode();
      this.decoder.decode(
        new EncodedAudioChunk({
          type: "key",
          timestamp: time,
          data: packet as Uint8Array<ArrayBuffer>,
        }),
      );
    } catch {
      // One damaged packet is 20 ms of silence. The next one starts anew.
      if (this.decoder?.state !== "closed") this.decoder?.close();
      this.decoder = null;
    }
  }

  close() {
    this.closed = true;
    if (this.decoder && this.decoder.state !== "closed") this.decoder.close();
    void this.context.close();
  }

  private decode(): AudioDecoder {
    const decoder = new AudioDecoder({
      output: (sound) => {
        const planes = Array.from({ length: CHANNELS }, (_, channel) => {
          const plane = new Float32Array(sound.numberOfFrames);
          sound.copyTo(plane, {
            planeIndex: Math.min(channel, sound.numberOfChannels - 1),
            format: "f32-planar",
          });
          return plane;
        });
        sound.close();
        this.node?.port.postMessage(
          planes,
          planes.map(({ buffer }) => buffer),
        );
      },
      error: () => {},
    });
    decoder.configure({
      codec: "opus",
      sampleRate: SAMPLE_RATE,
      numberOfChannels: CHANNELS,
      description: OPUS_HEAD,
    });
    return decoder;
  }
}
