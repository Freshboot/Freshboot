import * as fc from "fast-check";
import { expect, it } from "vitest";
import {
  parseThemeFile,
  resolveTokens,
  serializeThemeFile,
  type ThemeFile,
} from "@/theme/theme-file";

const theme: ThemeFile = {
  format: 1,
  name: "Night",
  author: "ada",
  base: "dark",
  tokens: resolveTokens("dark"),
};

const WORDS = [
  '"__proto__":',
  '"constructor":',
  '"tokens":{',
  "url(x)",
  "var(--a)",
  ";",
  "}",
  "\u202e",
  "1e999",
  "-0",
  "null",
  "[",
];

/** A theme file someone downloaded, cut and filled with nasty pieces. */
const damaged = fc
  .tuple(
    fc.constantFrom(
      serializeThemeFile(theme),
      '{"format":1,"name":"a","tokens":{"accent":"#f00","radius":4}}',
    ),
    fc.nat(),
    fc.nat(40),
    fc.oneof(fc.constantFrom(...WORDS), fc.string({ unit: "binary" })),
  )
  .map(([text, at, cut, piece]) => {
    const from = at % text.length;
    return text.slice(0, from) + piece + text.slice(from + cut);
  });

it("reads any theme file without breaking, and reads back what it writes", () => {
  fc.assert(
    fc.property(fc.oneof(damaged, fc.json(), fc.string()), (text) => {
      const read = parseThemeFile(text);
      if (!read.ok) return;
      const again = parseThemeFile(serializeThemeFile(read.theme));
      expect(again.ok && again.theme).toEqual(read.theme);
    }),
    { numRuns: 2000 },
  );
});
