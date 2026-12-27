import { describe, expect, it } from "vitest";
import { NetworkConditions, networkPresets } from "../../../types/network.ts";

describe("network presets", () => {
  it.each(Object.entries(networkPresets))(
    "%s fits the protocol",
    (_, preset) => {
      expect(NetworkConditions.strict().parse(preset)).toEqual(preset);
    },
  );
});
