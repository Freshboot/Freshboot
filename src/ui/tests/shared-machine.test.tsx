import { render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { SharedMachineView } from "@/share/SharedMachine";
import type { Shared, SharedMachine } from "@/types/share";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock("@/machine-screen/MachineScreen", () => ({
  MachineScreen: () => <p>screen</p>,
}));

const machine = (state: string) =>
  ({
    id: "m_1",
    system: { id: "debian-13", name: "Debian 13" },
    state: { state, at: new Date().toISOString() },
    lost: false,
    closeAsked: null,
    failure: null,
    progress: null,
    closingSoon: null,
  }) as unknown as SharedMachine;

it("tells a guest that the app is still on its way", () => {
  const shared = { id: "s_1", kind: "fresh", files: [] } as unknown as Shared;
  const { rerender } = render(
    <SharedMachineView
      shared={shared}
      machine={machine("installing")}
      name="Debian 13"
    />,
  );
  expect(screen.getByText("machine.state.installing")).toBeTruthy();
  expect(screen.getByText("screen")).toBeTruthy();
  rerender(
    <SharedMachineView
      shared={shared}
      machine={machine("opened")}
      name="Debian 13"
    />,
  );
  expect(screen.queryByText("machine.state.opened")).toBeNull();
});
