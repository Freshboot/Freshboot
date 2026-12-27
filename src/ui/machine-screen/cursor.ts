import type { ScreenFrame } from "@/types/screen-protocol";

export type CursorShape = Extract<
  ScreenFrame,
  { type: "cursor"; kind: "shape" }
>;

/** Browsers take no larger ones. */
const MOST = 128;

/** Draws the pointer of a machine, null when it is broken. */
export async function drawCursor(
  { png, width, height }: CursorShape,
  /** How much larger the machine is shown, and pixels per page pixel. */
  scale: number,
  density: number,
): Promise<{ image: HTMLCanvasElement; scale: number } | null> {
  const fits = Math.min(scale, MOST / Math.max(width, height, 1));
  let picture: ImageBitmap;
  try {
    picture = await createImageBitmap(
      new Blob([png as Uint8Array<ArrayBuffer>], { type: "image/png" }),
    );
  } catch {
    return null;
  }
  const image = document.createElement("canvas");
  image.width = Math.max(1, Math.round(width * fits * density));
  image.height = Math.max(1, Math.round(height * fits * density));
  const context = image.getContext("2d");
  if (!context) return null;
  context.imageSmoothingEnabled = fits * density < 1;
  context.drawImage(picture, 0, 0, image.width, image.height);
  picture.close();
  return { image, scale: fits };
}

/** Sets it as the browser's own pointer, which moves without any delay. */
export async function setCursor(
  element: HTMLElement,
  shape: CursorShape,
  scale: number,
  density: number,
  isWanted: () => boolean,
) {
  const drawn = await drawCursor(shape, scale, density);
  if (!isWanted()) return;
  if (!drawn) {
    element.style.cursor = "default";
    return;
  }
  const url = `url(${drawn.image.toDataURL()})`;
  const spot = (hot: number) =>
    Math.max(0, Math.min(Math.round(hot * drawn.scale), MOST - 1));
  const at = `${spot(shape.hotX)} ${spot(shape.hotY)}, default`;
  element.style.cursor = `${url} ${at}`;
  // Not every browser takes this one, and then the line above stays.
  if (density !== 1) {
    element.style.cursor = `image-set(${url} ${density}x) ${at}`;
  }
}
