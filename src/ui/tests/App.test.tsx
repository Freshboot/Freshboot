import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { App } from "@/App";
import { TooltipProvider } from "@/components/tooltip";
import { session } from "@/data/session";
import "@/lib/i18n";
import { navigate } from "@/lib/router";
import { fakeServer, me } from "./lib/server";

const ways = { waiting: null, passwords: true, sso: [] };

const app = () =>
  render(
    <TooltipProvider>
      <App />
    </TooltipProvider>,
  );

beforeEach(() => {
  window.history.replaceState({}, "", "/");
  session.set({ status: "loading", me: null });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it("asks for the first account on a new server", async () => {
  fakeServer({ "/auth": { setup: true, me: null, ...ways } });
  app();
  await screen.findByRole("heading", { name: "Create the first account" });
});

it("shows sign in when nobody is signed in", async () => {
  fakeServer({ "/auth": { setup: false, me: null, ...ways } });
  app();
  await screen.findByRole("heading", { name: "Sign in" });
});

it("says when the session ended", async () => {
  session.set({ status: "signed_in", me: me("admin") });
  fakeServer({ "/auth": { setup: false, me: null, ...ways } });
  app();
  await screen.findByRole("heading", { name: "Your session ended" });
});

it("gives a member a way to make a test and a viewer none", async () => {
  fakeServer({ "/auth": { setup: false, me: me("member"), ...ways } });
  app();
  await screen.findByRole("tree", {}, { timeout: 100 }).catch(() => {});
  await screen.findAllByRole("button", { name: "New test" });
  cleanup();

  session.set({ status: "loading", me: null });
  fakeServer({ "/auth": { setup: false, me: me("viewer"), ...ways } });
  app();
  await screen.findByRole("button", { name: "Settings" });
  expect(screen.queryByRole("button", { name: "New test" })).toBeNull();
});

it("shows the server settings to admins only", async () => {
  fakeServer({ "/auth": { setup: false, me: me("member"), ...ways } });
  app();
  await screen.findByRole("button", { name: "Settings" });
  act(() => navigate("/settings/people"));
  await screen.findByText("User name");
  expect(screen.queryByText("People and invites")).toBeNull();
  expect(screen.queryByText("Audit log")).toBeNull();
});
