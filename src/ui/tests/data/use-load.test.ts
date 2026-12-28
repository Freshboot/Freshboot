import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { useLoad } from "@/data/use-load";

const Thing = z.object({ name: z.string() });
const wait = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("asks again when no answer came", async () => {
  const fetch = vi
    .fn()
    .mockRejectedValueOnce(new TypeError("Failed to fetch"))
    .mockResolvedValue(Response.json({ name: "one" }));
  vi.stubGlobal("fetch", fetch);
  const { result, unmount } = renderHook(() => useLoad("/thing", Thing));
  await wait(0);
  expect(result.current.error).toBe("Failed to fetch");
  await wait(3000);
  expect(result.current).toMatchObject({ data: { name: "one" }, error: null });
  unmount();
});

it("does not ask again when the server said no", async () => {
  const fetch = vi.fn(async () =>
    Response.json(
      { error: { code: "not_found", message: "Gone" } },
      { status: 404 },
    ),
  );
  vi.stubGlobal("fetch", fetch);
  const { result, unmount } = renderHook(() => useLoad("/thing", Thing));
  await wait(10_000);
  expect(result.current.error).toBe("Gone");
  expect(fetch).toHaveBeenCalledTimes(1);
  unmount();
});
