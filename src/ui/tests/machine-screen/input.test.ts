import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buttonsOf, Wheel, type Point } from "@/machine-screen/pointer";
import { changeOf } from "@/machine-screen/soft-text";
import { SoundBuffer } from "@/machine-screen/sound-buffer";
import { TouchMouse } from "@/machine-screen/touch";

it("gives buttons the numbers of the machine", () => {
  expect([1, 2, 4, 8, 16, 3].map(buttonsOf)).toEqual([1, 4, 2, 8, 16, 5]);
});

it("adds up small turns of a trackpad and loses nothing", () => {
  const wheel = new Wheel();
  let total = 0;
  for (let i = 0; i < 100; i++) {
    wheel.turn({ deltaMode: 0, deltaX: 0, deltaY: 0.5 });
    total += wheel.take()?.dy ?? 0;
  }
  expect(total).toBeGreaterThanOrEqual(59);
});

it("knows wheels that count lines", () => {
  const wheel = new Wheel();
  wheel.turn({ deltaMode: 1, deltaX: 0, deltaY: -3 });
  expect(wheel.take()?.dy).toBe(-120);
});

describe("TouchMouse", () => {
  let log: string[];
  let canPan = false;
  const at = ({ x, y }: Point) => `${Math.round(x)},${Math.round(y)}`;
  const touch = new TouchMouse({
    point: (place, buttons) => log.push(`${at(place)} ${buttons}`),
    scroll: (by) => log.push(`scroll ${at(by)}`),
    zoom: (by) => log.push(`zoom ${by.toFixed(1)}`),
    pan: (by) => {
      if (canPan) log.push(`pan ${at(by)}`);
      return canPan;
    },
  });
  beforeEach(() => {
    vi.useFakeTimers();
    log = [];
    canPan = false;
  });
  afterEach(() => {
    touch.cancel();
    vi.useRealTimers();
  });

  it("clicks with a tap", () => {
    touch.down(1, { x: 5, y: 5 });
    touch.up(1);
    expect(log).toEqual(["5,5 0", "5,5 1", "5,5 0"]);
  });

  it("clicks the right button with a long press, once", () => {
    touch.down(1, { x: 5, y: 5 });
    vi.advanceTimersByTime(600);
    touch.up(1);
    expect(log).toEqual(["5,5 0", "5,5 4", "5,5 0"]);
  });

  it("drags with one finger and lets go when the finger is taken away", () => {
    touch.down(1, { x: 0, y: 0 });
    touch.move(1, { x: 50, y: 0 });
    touch.cancel();
    expect(log).toEqual(["0,0 0", "0,0 1", "50,0 1", "50,0 0"]);
  });

  it("scrolls with two fingers, or moves a view that is zoomed in", () => {
    touch.down(1, { x: 0, y: 0 });
    touch.down(2, { x: 100, y: 0 });
    const both = (y: number) => {
      touch.move(1, { x: 0, y });
      touch.move(2, { x: 100, y });
    };
    both(20);
    both(40);
    expect(log.filter((line) => line.startsWith("scroll"))).not.toEqual([]);
    expect(log.join()).not.toMatch(/ 1/);
    log = [];
    canPan = true;
    both(60);
    expect(log).toEqual(["pan 0,10", "pan 0,10"]);
  });

  it("zooms with a pinch", () => {
    touch.down(1, { x: 0, y: 0 });
    touch.down(2, { x: 100, y: 0 });
    touch.move(2, { x: 120, y: 0 });
    touch.move(2, { x: 240, y: 0 });
    touch.up(2);
    touch.up(1);
    expect(log).toEqual(["zoom 1.0", "zoom 2.0"]);
  });
});

describe("text from an on screen keyboard", () => {
  it("types only what is new", () => {
    expect(changeOf("hell", "hello")).toEqual({ erase: 0, text: "o" });
    expect(changeOf("teh", "the ")).toEqual({ erase: 2, text: "he " });
    expect(changeOf("ab", "a")).toEqual({ erase: 1, text: "" });
  });

  it("counts accents and emoji as one letter", () => {
    expect(changeOf("e", "é")).toEqual({ erase: 1, text: "é" });
    expect(changeOf("a👨‍👩‍👧", "a")).toEqual({ erase: 1, text: "" });
  });
});

describe("SoundBuffer", () => {
  const part = (ms: number) => {
    const samples = new Float32Array(ms * 48).fill(0.5);
    return [samples, samples];
  };
  const pull = (buffer: SoundBuffer, ms: number) => {
    const out = [new Float32Array(ms * 48), new Float32Array(ms * 48)];
    buffer.pull(out);
    return out[0]?.some((sample) => sample !== 0) ?? false;
  };

  it("waits for a little, plays, and starts again after a gap", () => {
    const buffer = new SoundBuffer();
    buffer.push(part(20));
    expect(pull(buffer, 10)).toBe(false);
    buffer.push(part(20));
    buffer.push(part(20));
    expect(pull(buffer, 10)).toBe(true);
    pull(buffer, 60);
    expect(buffer.gaps).toBe(1);
    buffer.push(part(20));
    expect(pull(buffer, 10)).toBe(false);
  });

  it("never falls far behind", () => {
    const buffer = new SoundBuffer();
    for (let i = 0; i < 50; i++) buffer.push(part(20));
    expect(buffer.bufferedMs).toBeLessThanOrEqual(200);
  });

  it.each([0.99, 1, 1.01])(
    "keeps up with a machine whose clock runs at %f, without a click",
    (clock) => {
      const buffer = new SoundBuffer();
      const out = new Float32Array(128);
      let made = 0;
      let last = 0;
      let step = 0;
      const wave = (length: number) =>
        Float32Array.from({ length }, () => Math.sin((made++ / 48) * 2.7));
      // A minute in rounds of 128 samples. Pieces of 20 ms come a bit unevenly.
      for (let played = 0; played < 60 * 48_000; played += 128) {
        const late = (Math.floor(made / 960) % 3) * 240;
        while (made + 960 + late <= played * clock) buffer.push([wave(960)]);
        buffer.pull([out]);
        for (const sample of out) {
          if (played > 9600) step = Math.max(step, Math.abs(sample - last));
          last = sample;
        }
      }
      expect(buffer.gaps).toBe(0);
      expect(buffer.bufferedMs).toBeGreaterThan(10);
      expect(buffer.bufferedMs).toBeLessThan(120);
      // The steepest place of the wave itself is 0.056.
      expect(step).toBeLessThan(0.06);
    },
  );
});
