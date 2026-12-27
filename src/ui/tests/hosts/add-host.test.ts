import { expect, it } from "vitest";
import { ADD_HOST, addressProblem } from "@/hosts/add-host";
import { routeOf } from "@/lib/router";

it("has a page of its own", () => {
  expect(routeOf(ADD_HOST)).toEqual({ page: "add-host" });
});

it.each([
  ["https://freshboot.example.com", null],
  ["http://freshboot.example.com:8400", "http"],
  ["http://10.0.0.5:8400", "http"],
  ["http://localhost:8400", "loopback"],
  ["http://127.0.0.1:8400", "loopback"],
  ["https://[::1]:8400", "loopback"],
  ["not an address", null],
])("knows what is wrong with %s", (address, problem) => {
  expect(addressProblem(address)).toBe(problem);
});
