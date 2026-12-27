import { expect, it } from "vitest";
import { childOf, parentOf } from "@/machines/guest-path";
import { readLog } from "@/machines/log-lines";
import { machineNames } from "@/machines/names";
import type { Machine } from "@/types/tests";

it("goes up and down folders of each system", () => {
  expect(parentOf("/home/user")).toBe("/home");
  expect(parentOf("/home")).toBe("/");
  expect(parentOf("/")).toBeNull();
  expect(parentOf("C:\\Users\\User")).toBe("C:\\Users");
  expect(parentOf("C:\\Users")).toBe("C:\\");
  expect(parentOf("C:\\")).toBeNull();
  expect(childOf("/", "home")).toBe("/home");
  expect(childOf("/home", "user")).toBe("/home/user");
  expect(childOf("C:\\Users", "User")).toBe("C:\\Users\\User");
});

it("numbers machines of the same system", () => {
  const machines = ["Debian 13", "Windows 11", "Debian 13"].map(
    (name) => ({ system: { name } }) as Machine,
  );
  expect(machineNames(machines)).toEqual([
    "Debian 13 (1)",
    "Windows 11",
    "Debian 13 (2)",
  ]);
});

it("leaves out log lines it can't read", () => {
  expect(readLog('{"at": "now"\nnull\n[]\n\nplain words')).toEqual([]);
});
