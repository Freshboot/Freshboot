import { describe, expect, it } from "vitest";
import {
  keepInside,
  NO_ZOOM,
  pixelAt,
  place,
  sizeFor,
  zoomAround,
} from "@/machine-screen/placement";

const space = { width: 1000, height: 600 };

describe("place", () => {
  it("matches pixels when the machine nearly fills the space", () => {
    const box = place(space, { width: 1000, height: 598 }, 1);
    expect(box).toEqual({
      left: 0,
      top: 1,
      width: 1000,
      height: 598,
      exact: true,
    });
  });

  it("draws each pixel as 2x2 on a dense display", () => {
    expect(place(space, { width: 1000, height: 600 }, 2)).toMatchObject({
      width: 1000,
      exact: true,
    });
    expect(place(space, { width: 2000, height: 1200 }, 2)).toMatchObject({
      width: 1000,
      exact: true,
    });
  });

  it("scales another size and keeps its shape", () => {
    expect(place(space, { width: 500, height: 1000 }, 1)).toEqual({
      left: 350,
      top: 0,
      width: 300,
      height: 600,
      exact: false,
    });
  });
});

describe("zoom", () => {
  it("keeps what is under the fingers there", () => {
    const at = { x: 250, y: 150 };
    const before = pixelAt(at, place(space, space, 1), space);
    const zoom = zoomAround(NO_ZOOM, 3, at, space);
    expect(pixelAt(at, place(space, space, 1, zoom), space)).toEqual(before);
  });

  it("stops at the edges and at the whole picture", () => {
    const box = { width: 2000, height: 1200 };
    expect(keepInside({ factor: 2, x: 900, y: -900 }, space, box)).toEqual({
      factor: 2,
      x: 500,
      y: -300,
    });
    expect(zoomAround(NO_ZOOM, 0.1, { x: 0, y: 0 }, space).factor).toBe(1);
  });
});

it("finds the pixel of the machine and never one outside of it", () => {
  const machine = { width: 100, height: 100 };
  const box = place(space, machine, 1);
  expect(pixelAt({ x: 500, y: 300 }, box, machine)).toEqual({ x: 50, y: 50 });
  expect(pixelAt({ x: -5, y: 9999 }, box, machine)).toEqual({ x: 0, y: 99 });
});

describe("sizeFor", () => {
  it("fills the space, with every pixel only when asked", () => {
    expect(sizeFor(space, 1)).toMatchObject({ width: 1000, height: 600 });
    expect(sizeFor(space, 2)).toMatchObject({ width: 1000, height: 600 });
    expect(sizeFor(space, 1.5)).toMatchObject({ width: 1500, height: 900 });
    expect(sizeFor(space, 2, true)).toEqual({
      width: 2000,
      height: 1200,
      scalePercent: 200,
    });
  });

  it("asks a phone for a desktop that is large enough", () => {
    const { width, height } = sizeFor({ width: 390, height: 700 }, 3);
    expect(width).toBeGreaterThanOrEqual(799);
    expect(width / height).toBeCloseTo(390 / 700, 2);
  });
});
