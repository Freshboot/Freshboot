import { expect, it } from "vitest";
import { findSources, matches, registerFindSource } from "@/find/sources";

const item = { id: "a", title: "Debian 13", keywords: "linux", run() {} };

it("finds by every word typed", () => {
  expect(matches(item, "")).toBe(true);
  expect(matches(item, "deb 13")).toBe(true);
  expect(matches(item, "LINUX debian")).toBe(true);
  expect(matches(item, "debian windows")).toBe(false);
});

it("lets a part of the app add its own group, in order", () => {
  const source = (id: string, order: number) => ({
    id,
    order,
    title: () => id,
    items: () => [item],
  });
  const later = registerFindSource(source("later", 2));
  const first = registerFindSource(source("first", 1));
  expect(findSources().map(({ id }) => id)).toEqual(["first", "later"]);
  later();
  first();
  expect(findSources()).toEqual([]);
});
