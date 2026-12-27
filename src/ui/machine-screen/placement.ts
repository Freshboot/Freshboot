import type { Point } from "./pointer";

export interface Size {
  width: number;
  height: number;
}

/** How far the view is zoomed in, and where it looks. */
export interface Zoom {
  /** 1 shows the whole picture. */
  factor: number;
  /** How far the picture is moved from the middle, in page pixels. */
  x: number;
  y: number;
}

export interface Box extends Size {
  left: number;
  top: number;
  /** Every pixel of the picture covers whole pixels of the display. */
  exact: boolean;
}

export const NO_ZOOM: Zoom = { factor: 1, x: 0, y: 0 };
const MOST_ZOOM = 6;
/** Machines round their size down, so a picture may leave this many pixels. */
const NEARLY = 32;

const clamp = (value: number, most: number) =>
  Math.max(-most, Math.min(value, most));

/**
 * Where the picture goes. It fits the space and keeps its shape. When its
 * pixels nearly fit the ones of the display they are matched, so it is sharp.
 */
export function place(
  space: Size,
  picture: Size,
  density: number,
  zoom: Zoom = NO_ZOOM,
): Box {
  let scale = Math.min(
    space.width / picture.width,
    space.height / picture.height,
  );
  const whole = Math.floor(scale * density) / density;
  const spare = Math.min(
    space.width - picture.width * whole,
    space.height - picture.height * whole,
  );
  const exact = whole > 0 && spare * density < NEARLY;
  if (exact) scale = whole;
  scale *= zoom.factor;
  const [width, height] = [picture.width * scale, picture.height * scale];
  // On whole pixels of the display, or every line would be blurred.
  const snap = (value: number) => Math.round(value * density) / density;
  return {
    left: snap((space.width - width) / 2 + zoom.x),
    top: snap((space.height - height) / 2 + zoom.y),
    width,
    height,
    exact: exact && zoom.factor === 1,
  };
}

/** Keeps the picture from being moved further than its edges. */
export function keepInside(zoom: Zoom, space: Size, box: Size): Zoom {
  return {
    factor: zoom.factor,
    x: clamp(zoom.x, Math.max(0, (box.width - space.width) / 2)),
    y: clamp(zoom.y, Math.max(0, (box.height - space.height) / 2)),
  };
}

/** Zooms so that what is under a point stays there. */
export function zoomAround(
  zoom: Zoom,
  by: number,
  at: Point,
  space: Size,
): Zoom {
  const factor = Math.max(1, Math.min(zoom.factor * by, MOST_ZOOM));
  const change = factor / zoom.factor;
  const [x, y] = [at.x - space.width / 2, at.y - space.height / 2];
  return {
    factor,
    x: x - (x - zoom.x) * change,
    y: y - (y - zoom.y) * change,
  };
}

/** The pixel of the machine under a point, held inside its screen. */
export function pixelAt(at: Point, box: Box, machine: Size): Point {
  const inside = (part: number, most: number) =>
    Math.max(0, Math.min(Math.floor(part * most), most - 1));
  return {
    x: inside((at.x - box.left) / box.width, machine.width),
    y: inside((at.y - box.top) / box.height, machine.height),
  };
}

/** Smaller than this and dialogs of a desktop don't fit any more. */
const LEAST: Size = { width: 800, height: 600 };

/**
 * What to ask the machine for, so it fills the space. On a display with small
 * pixels each one of the machine covers 2x2 or 3x3, since most systems would
 * draw everything tiny. `fine` uses every pixel instead.
 */
export function sizeFor(space: Size, density: number, fine = false) {
  const step = fine ? 1 : Math.max(1, Math.round(density - 0.25));
  const scale = density / step;
  const [width, height] = [space.width * scale, space.height * scale];
  const grow = Math.max(1, LEAST.width / width, LEAST.height / height);
  return {
    width: Math.floor(width * grow),
    height: Math.floor(height * grow),
    scalePercent: Math.round((fine ? density : 1) * 100),
  };
}
