/** The long edge of the pictures an agent gets. */
export const PICTURE_EDGE = 1280;

/** The size of a machine's screen and of the picture an agent has of it. */
export interface Shot {
  width: number;
  height: number;
  imageWidth: number;
  imageHeight: number;
}

/** What one key knows about one machine. */
interface Known {
  shot?: Shot;
  /** The parts of the screen it was told about, with their centers. */
  elements?: Map<string, { x: number; y: number }>;
  /** Its last call about the machine. */
  calledAt: number;
}

/** The size a picture of a screen has, like the host scales it. */
export function shotOf(width: number, height: number): Shot {
  const long = Math.max(width, height);
  const scale = (side: number) =>
    long > PICTURE_EDGE
      ? Math.max(1, Math.floor((side * PICTURE_EDGE + long / 2) / long))
      : side;
  return {
    width,
    height,
    imageWidth: scale(width),
    imageHeight: scale(height),
  };
}

/** From a pixel of the picture to the pixel of the screen under its middle. */
export function toScreen(shot: Shot, x: number, y: number) {
  const scale = (at: number, screen: number, picture: number) =>
    Math.min(screen - 1, Math.floor(((at + 0.5) * screen) / picture));
  return {
    x: scale(x, shot.width, shot.imageWidth),
    y: scale(y, shot.height, shot.imageHeight),
  };
}

/** From a pixel of the screen to the pixel of the picture that shows it. */
export function toPicture(shot: Shot, x: number, y: number) {
  return {
    x: Math.floor((x * shot.imageWidth) / shot.width),
    y: Math.floor((y * shot.imageHeight) / shot.height),
  };
}

/**
 * What agents were last shown, so their positions and element ids mean
 * something in the next call. It is gone after a restart of the server.
 */
export class Memory {
  private readonly machines = new Map<string, Map<string, Known>>();

  of(machineId: string, keyId: string): Known {
    let keys = this.machines.get(machineId);
    if (!keys) this.machines.set(machineId, (keys = new Map()));
    let known = keys.get(keyId);
    if (!known) keys.set(keyId, (known = { calledAt: Date.now() }));
    return known;
  }

  forget(machineId: string): void {
    this.machines.delete(machineId);
  }
}
