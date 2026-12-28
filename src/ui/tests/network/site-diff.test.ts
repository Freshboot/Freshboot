import { expect, it } from "vitest";
import { onlyIn } from "@/results/site-diff";
import type { Site } from "@/types/network";

const site = (name: string, system = false) =>
  ({ site: name, named: true, system }) as Site;

it("gives what only one test contacted, without the system's own", () => {
  const older = [site("example.com"), site("old.example.com")];
  const newer = [
    site("example.com"),
    site("ads.example.net"),
    site("updates.example.org", true),
  ];
  expect(onlyIn(newer, older).map(({ site }) => site)).toEqual([
    "ads.example.net",
  ]);
  expect(onlyIn(older, newer).map(({ site }) => site)).toEqual([
    "old.example.com",
  ]);
});
