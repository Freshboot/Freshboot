import { expect, it } from "vitest";
import { AtOnce } from "../at-once.ts";

it("runs only so many at once and the others in order", async () => {
  const places = new AtOnce(2);
  const ends: (() => void)[] = [];
  const started: number[] = [];
  const all = [0, 1, 2, 3].map((one) =>
    places.run(() => {
      started.push(one);
      return new Promise<void>((resolve) => ends.push(resolve));
    }),
  );
  expect(started).toEqual([0, 1]);
  expect(places.waiting).toBe(2);
  ends[1]!();
  await all[1];
  expect(started).toEqual([0, 1, 2]);
  ends[0]!();
  await all[0];
  expect(started).toEqual([0, 1, 2, 3]);
  expect(places.waiting).toBe(0);
  ends.forEach((end) => end());
  await Promise.all(all);
});

it("frees its place after a failure", async () => {
  const places = new AtOnce(1);
  await expect(
    places.run(() => Promise.reject(new Error("no"))),
  ).rejects.toThrow("no");
  await expect(places.run(() => Promise.resolve(1))).resolves.toBe(1);
});
