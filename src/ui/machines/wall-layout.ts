/** Places the machines of a test so their pictures get as large as they can. */

export interface WallSpace {
  width: number;
  height: number;
  /** Between two cards. */
  gap: number;
  /** What a card needs on top of its picture. */
  chrome: number;
  /** No card is narrower, or its text would not fit. */
  minCard: number;
  /** Below this the wall scrolls. */
  minPicture: number;
}

interface Placed {
  rows: number[][];
  picture: number;
}

const widthOf = (
  shape: number,
  picture: number,
  { minCard, width }: WallSpace,
) => Math.min(width, Math.max(minCard, shape * picture));

/** Fills rows in order with pictures of this height. */
function fill(shapes: number[], picture: number, space: WallSpace): number[][] {
  const rows: number[][] = [];
  let left = -1;
  shapes.forEach((shape, at) => {
    const width = widthOf(shape, picture, space);
    if (left >= width + space.gap) {
      rows.at(-1)!.push(at);
      left -= width + space.gap;
    } else {
      rows.push([at]);
      left = space.width - width;
    }
  });
  return rows;
}

/**
 * `shapes` is width by height of each screen. Gives the rows and one height for
 * every picture, the largest where all fit without scrolling.
 */
export function arrange(shapes: number[], space: WallSpace): Placed {
  const { width, height, gap, chrome, minPicture } = space;
  const widest = Math.max(...shapes);
  const fits = (picture: number) => {
    const rows = fill(shapes, picture, space).length;
    return rows * (picture + chrome) + (rows - 1) * gap <= height;
  };
  // A picture never gets cut at the sides.
  let high = Math.max(minPicture, Math.min(height - chrome, width / widest));
  let low = Math.min(minPicture, high);
  if (fits(high)) low = high;
  while (high - low > 1) {
    const middle = (low + high) / 2;
    if (fits(middle)) low = middle;
    else high = middle;
  }
  const picture = Math.floor(low);
  return { rows: fill(shapes, picture, space), picture };
}

export const cardWidth = (shape: number, picture: number, space: WallSpace) =>
  Math.floor(widthOf(shape, picture, space));
