import { render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { ScreenNote } from "@/machine-screen/ScreenStatus";
import type { ScreenSession, ScreenState } from "@/machine-screen/session";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

const me = { id: 1, name: "luca", guest: false, asks: false };
const state = {
  phase: "live",
  control: false,
  mayControl: true,
  mustAsk: false,
  by: "luca",
  taken: true,
} as ScreenState;

it.each([
  ["another window of yours", true, "screen.yourOther"],
  ["somebody else", false, "screen.taken"],
])("says when %s took over", (_, you, text) => {
  render(
    <ScreenNote
      session={{} as ScreenSession}
      state={{ ...state, people: [{ ...me, you, control: true }] }}
      onControl={() => {}}
    />,
  );
  expect(screen.getByRole("status").textContent).toBe(text);
});
