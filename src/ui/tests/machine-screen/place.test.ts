import { describe, expect, it } from "vitest";
import { parsePlace, placeText } from "@/machine-screen/place";

describe("a place on the map", () => {
  it("is read the way maps copy it", () => {
    const berlin = { latitude: 52.52, longitude: 13.405 };
    expect(parsePlace("52.52, 13.405")).toEqual(berlin);
    expect(parsePlace(" 52.52 13.405 ")).toEqual(berlin);
    expect(parsePlace("-33.9,-151")).toEqual({
      latitude: -33.9,
      longitude: -151,
    });
    expect(parsePlace(placeText(berlin))).toEqual(berlin);
  });

  it("is refused when it is none", () => {
    for (const text of ["", "52", "91, 0", "0, 181", "a, b", "1, 2, 3", "1,"]) {
      expect(parsePlace(text)).toBeUndefined();
    }
  });
});
