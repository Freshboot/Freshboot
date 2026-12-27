import { expect, it } from "vitest";
import { routeOf } from "@/lib/router";

it("knows every page by its address", () => {
  expect(routeOf("/")).toEqual({ page: "tests" });
  expect(routeOf("/tests")).toEqual({ page: "tests" });
  expect(routeOf("/tests/new")).toEqual({ page: "new-test" });
  expect(routeOf("/tests/t_1")).toEqual({ page: "test", test: "t_1" });
  expect(routeOf("/tests/t_1/m_2")).toEqual({
    page: "machine",
    test: "t_1",
    machine: "m_2",
  });
  expect(routeOf("/apps")).toEqual({ page: "apps" });
  expect(routeOf("/apps/a_1")).toEqual({ page: "app", app: "a_1" });
  expect(routeOf("/results")).toEqual({ page: "results" });
  expect(routeOf("/systems")).toEqual({ page: "systems" });
  expect(routeOf("/settings")).toEqual({ page: "settings", section: null });
  expect(routeOf("/settings/look")).toEqual({
    page: "settings",
    section: "look",
  });
});

it("does not take what is not an id into a request", () => {
  for (const path of [
    "/tests/..%2f",
    "/tests/t_1/a?b",
    "/apps/..%2f",
    "/apps/a_1/b",
    "/nothing",
    "/tests/a/b/c",
  ]) {
    expect(routeOf(path)).toEqual({ page: "missing" });
  }
});
