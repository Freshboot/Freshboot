import { describe, expect, it } from "vitest";
import { arrange, cardWidth, type WallSpace } from "@/machines/wall-layout";

const space: WallSpace = {
  width: 1130,
  height: 806,
  gap: 12,
  chrome: 84,
  minCard: 248,
  minPicture: 160,
};
const WIDE = 1.6;
const PHONE = 9 / 19;

const heightOf = ({ rows, picture }: ReturnType<typeof arrange>) =>
  rows.length * (picture + space.chrome) + (rows.length - 1) * space.gap;

describe("the wall", () => {
  it.each([
    ["one", [WIDE]],
    ["two", [WIDE, WIDE]],
    ["four with a phone", [WIDE, WIDE, WIDE, PHONE]],
    ["eight mixed", [...Array(5).fill(WIDE), ...Array(3).fill(PHONE)]],
    ["eight phones", Array(8).fill(PHONE)],
  ])("fits %s without scrolling and in order", (_, shapes: number[]) => {
    const placed = arrange(shapes, space);
    expect(heightOf(placed)).toBeLessThanOrEqual(space.height);
    expect(placed.rows.flat()).toEqual(shapes.map((_, at) => at));
    for (const row of placed.rows) {
      const widths = row.map((at) =>
        cardWidth(shapes[at]!, placed.picture, space),
      );
      const total = widths.reduce((sum, width) => sum + width, 0);
      expect(total + (row.length - 1) * space.gap).toBeLessThanOrEqual(
        space.width,
      );
    }
  });

  it("gives fewer machines larger pictures", () => {
    const [one, two, eight] = [1, 2, 8].map(
      (count) => arrange(Array(count).fill(WIDE), space).picture,
    );
    expect(one).toBeGreaterThan(two!);
    expect(two).toBeGreaterThan(eight!);
  });

  it("scrolls before pictures get too small", () => {
    const placed = arrange(Array(30).fill(WIDE), space);
    expect(placed.picture).toBe(space.minPicture);
    expect(heightOf(placed)).toBeGreaterThan(space.height);
  });

  it("never makes a card wider than the page", () => {
    const narrow = { ...space, width: 300 };
    const { picture } = arrange([WIDE, WIDE], narrow);
    expect(cardWidth(WIDE, picture, narrow)).toBeLessThanOrEqual(300);
  });
});
