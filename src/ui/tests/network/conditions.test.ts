import { expect, it } from "vitest";
import {
  choiceOf,
  networkOf,
  ownValuesOf,
  parseOwn,
  presets,
} from "@/network/conditions";

it("knows each entry of the menu by its values", () => {
  for (const choice of ["normal", "off", ...presets] as const) {
    expect(choiceOf(networkOf(choice))).toBe(choice);
  }
  const own = { mode: "internet", conditions: { delayMs: 5 } } as const;
  expect(choiceOf(own)).toBe("own");
});

it("takes typed values, an empty or zero one being no limit", () => {
  const empty = ownValuesOf({});
  expect(parseOwn(empty)).toEqual({});
  expect(parseOwn({ ...empty, delayMs: " 200 ", upKbps: "0" })).toEqual({
    delayMs: 200,
  });
  for (const wrong of [
    { delayMs: "-1" },
    { delayMs: "1.5" },
    { lossPercent: "101" },
    { downKbps: "fast" },
  ]) {
    expect(parseOwn({ ...empty, ...wrong })).toBeNull();
  }
});
