import type { Test } from "@/types/tests";

/** The app a test was about. Its machines all got the same build. */
export const appOf = (test: Test) =>
  test.machines.find((machine) => machine.app)?.app ?? null;
