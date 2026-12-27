// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ScreenSession } from "@/machine-screen/session";

const opened: string[] = [];

beforeEach(() => {
  vi.useFakeTimers();
  opened.length = 0;
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(
    {} as never,
  );
  vi.stubGlobal(
    "WebSocket",
    class {
      static OPEN = 1;
      readyState = 0;
      constructor(url: URL) {
        opened.push(url.pathname);
      }
      close() {}
    },
  );
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("connects the moment a starting machine is up", () => {
  const session = new ScreenSession({ machine: "m_1", starting: true });
  const close = session.open();
  expect(opened).toEqual([]);
  expect(session.getState()).toMatchObject({
    phase: "lost",
    reason: { code: "starting" },
  });
  session.ready();
  expect(opened).toEqual(["/ws/v1/machines/m_1/screen"]);
  close();
});
