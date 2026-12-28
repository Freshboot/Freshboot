import { expect, it } from "vitest";
import i18n from "i18next";
import "@/lib/i18n";
import { formatDuration } from "@/lib/format";
import {
  hasScreen,
  isBusy,
  isDark,
  isUsable,
  machineReason,
  machineText,
  machineTone,
} from "@/lib/machines";
import type { Machine } from "@/types/tests";

const { t } = i18n;
const at = "2026-01-01T00:00:00.000Z";
const machine = (state: object, more: Partial<Machine> = {}) =>
  ({
    state: { run: 1, at, ...state },
    lost: false,
    closeAsked: false,
    progress: null,
    failure: null,
    ...more,
  }) as Machine;

it("says its place and why it waits", () => {
  const queued = machine({
    state: "queued",
    place: 3,
    reason: "no_memory",
    message: "",
  });
  expect(machineText(t, queued)).toBe("Waiting, place 3");
  expect(machineReason(t, queued)).toContain("no free memory");
  expect(hasScreen(queued)).toBe(false);
  expect(isBusy(queued)).toBe(true);
});

it("gives no reason to wait before the queue looked", () => {
  const fresh = machine({
    state: "queued",
    place: 1,
    reason: "opening",
    message: "",
  });
  expect(machineText(t, fresh)).toBe("Starting");
  expect(machineReason(t, fresh)).toBeNull();
});

it("shows the words of a host for a reason it does not know", () => {
  const queued = machine({
    state: "queued",
    place: 1,
    reason: "something_new",
    message: "Waits for the moon",
  });
  expect(machineReason(t, queued)).toBe("Waits for the moon");
});

it("never calls no window or not checked open", () => {
  for (const state of ["no_window", "unverified"]) {
    const one = machine({ state, message: "" });
    expect(machineTone(one)).toBe("warn");
    expect(machineText(t, one)).not.toMatch(/open/i);
    expect(isUsable(one)).toBe(true);
  }
});

it("says lost, not closed, when the host is gone", () => {
  const lost = machine({ state: "opened" }, { lost: true });
  expect(machineText(t, lost)).toBe("Host lost");
  expect(machineTone(lost)).toBe("warn");
  expect(isUsable(lost)).toBe(false);
  expect(isBusy(lost)).toBe(false);
});

it("keeps a failed machine that still runs usable", () => {
  const failed = (usable: boolean) =>
    machine({
      state: "failed",
      step: "installing",
      message: "Code 1603",
      usable,
    });
  expect(machineText(t, failed(true))).toBe("Install failed");
  expect(machineReason(t, failed(true))).toBe("Code 1603");
  expect(isUsable(failed(true))).toBe(true);
  expect(hasScreen(failed(false))).toBe(false);
});

it("writes times short", () => {
  expect(formatDuration(240)).toBe("0.2s");
  expect(formatDuration(-5)).toBe("0s");
  expect(formatDuration(42_900)).toBe("42s");
  expect(formatDuration(125_000)).toBe("2m 5s");
  expect(formatDuration(3_600_000)).toBe("1h");
});

it("a computer shows its screen while it starts, a phone does not", () => {
  const dark = (state: string, form: "desktop" | "phone") =>
    isDark({ ...machine({ state }), system: { form } });
  expect(dark("queued", "desktop")).toBe(true);
  expect(dark("starting", "desktop")).toBe(false);
  expect(dark("starting", "phone")).toBe(true);
  expect(dark("ready", "phone")).toBe(false);
});
