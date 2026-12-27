import { fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { Tree } from "@/components/tree";

const groups = [
  {
    id: "t_1",
    name: "First",
    items: [{ id: "m_1", name: "Windows 11", detail: "Ready" }],
  },
  { id: "t_2", name: "Second", items: [] },
];

it("moves, closes and opens with the keyboard", () => {
  const openGroup = vi.fn();
  const openItem = vi.fn();
  render(
    <Tree
      label="Open tests"
      groups={groups}
      onOpenGroup={openGroup}
      onOpenItem={openItem}
    />,
  );
  const first = screen.getByRole("treeitem", { name: /^First/ });
  const stops = screen
    .getAllByRole("treeitem")
    .filter((item) => item.tabIndex === 0);
  expect(stops).toEqual([first]);

  first.focus();
  fireEvent.keyDown(first, { key: "ArrowDown" });
  const machine = screen.getByRole("treeitem", { name: /Windows 11/ });
  expect(document.activeElement).toBe(machine);
  fireEvent.keyDown(machine, { key: "Enter" });
  expect(openItem).toHaveBeenCalledWith("t_1", "m_1");

  fireEvent.keyDown(machine, { key: "ArrowLeft" });
  expect(document.activeElement).toBe(first);
  fireEvent.keyDown(first, { key: "ArrowLeft" });
  expect(screen.queryByRole("treeitem", { name: /Windows 11/ })).toBeNull();
  fireEvent.keyDown(first, { key: "Enter" });
  expect(openGroup).toHaveBeenCalledWith("t_1");
});
