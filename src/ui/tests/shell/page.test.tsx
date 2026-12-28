import { fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { Page } from "@/shell/Page";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

const crumbs = [
  { label: "Tests", path: "/tests" },
  { label: "Release check", path: "/tests/t_1" },
  { label: "Windows 11" },
];
const show = (width: number) => {
  vi.stubGlobal("innerWidth", width);
  render(<Page crumbs={crumbs}>Here</Page>);
  return within(screen.getByRole("navigation", { name: "frame.breadcrumb" }));
};

afterEach(() => {
  vi.unstubAllGlobals();
  history.replaceState(null, "", "/");
});

it("names every place above on a computer", () => {
  const names = show(1440).getAllByRole("button");
  expect(names.map((one) => one.textContent)).toEqual([
    "Tests",
    "Release check",
  ]);
});

it("shows only where you are on a phone, with a way back", () => {
  const nav = show(390);
  expect(nav.getByText("Windows 11")).toBeTruthy();
  expect(nav.queryByText("Tests")).toBeNull();
  fireEvent.click(nav.getByRole("button", { name: "Release check" }));
  expect(location.pathname).toBe("/tests/t_1");
});
