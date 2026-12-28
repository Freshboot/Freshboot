import fs from "node:fs";
import path from "node:path";
import type { Locator, Page } from "@playwright/test";
import type { Test } from "../src/types/tests.ts";
import { client } from "./lib/client.ts";
import { expect, test, type Stack } from "./lib/stack.ts";

const card = (page: Page, name: string) =>
  page.locator("[data-slot=wall]").getByRole("group", { name, exact: true });
const isIn = (one: Locator, state: string) =>
  expect(one).toHaveAttribute("data-state", state, { timeout: 15_000 });
const heading = (page: Page, name: string) =>
  page.getByRole("heading", { level: 1, name });
const fixtures = path.resolve(
  import.meta.dirname,
  "../src/backend/tests/apps/fixtures/files",
);
/** A small real package. The fake host does what its name says. */
const file = (fixture: string, name = fixture) => ({
  name,
  mimeType: "application/octet-stream",
  buffer: fs.readFileSync(path.join(fixtures, fixture)),
});
/** Picks files after a click on the button. */
async function give(
  page: Page,
  button: string,
  files: ReturnType<typeof file> | ReturnType<typeof file>[],
) {
  const chooser = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: button }).click();
  await (await chooser).setFiles(files);
}
const isLive = (page: Page) =>
  expect(page.locator("[data-takes-keys]")).toHaveAttribute(
    "data-phase",
    "live",
    { timeout: 15_000 },
  );

/** Opens a test and waits until each machine is ready. */
async function openTest(stack: Stack, systems: string[], name = "Check") {
  const api = client(stack.url);
  const made = await api.open({
    name,
    systems: systems.map((system) => ({ system })),
  });
  for (const { id } of made.machines) {
    await expect.poll(() => api.state(id), { timeout: 15_000 }).toBe("ready");
  }
  return { api, test: made };
}

async function choose(page: Page, ...names: string[]) {
  const systems = page.getByRole("group", { name: "Systems" });
  await expect(systems.getByRole("checkbox").first()).toBeVisible();
  for (const box of await systems.getByRole("checkbox").all()) {
    if (await box.isChecked()) await box.click();
  }
  for (const name of names) {
    await systems.getByRole("checkbox", { name }).click();
  }
}

test("three systems with an app, one fails, then wipe, close and add", async ({
  page,
}) => {
  await page.goto("/");
  await expect(heading(page, "New test")).toBeAttached();
  await give(page, "Choose files", [
    file("hello-setup.exe", "hello-fail-install.exe"),
    file("hello.deb"),
    file("hello.apk"),
  ]);
  await expect(page.getByText("hello.deb").first()).toBeVisible();
  await choose(page, "Windows 11", "Debian 13", "Android 16 phone");
  await page.getByRole("button", { name: "Open 3 machines" }).click();

  const windows = card(page, "Windows 11");
  const debian = card(page, "Debian 13");
  const phone = card(page, "Android 16 phone");
  await isIn(windows, "failed");
  await isIn(debian, "opened");
  await isIn(phone, "opened");
  await expect(windows).toContainText("Install failed");
  await expect(windows).toContainText(
    "The installer ended with exit code 1603",
  );

  // The button of the failed one goes to its log.
  await windows.getByRole("button", { name: "See what happened" }).click();
  await isLive(page);
  await expect(page.getByRole("tab", { name: "Logs" })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await page.getByRole("tab", { name: "Activity" }).click();
  await expect(
    page.getByRole("list", { name: "Activity" }).getByText("Install failed"),
  ).toBeVisible();
  await page.keyboard.press("Control+Shift+ArrowDown");
  await expect(heading(page, "Debian 13")).toBeAttached();
  await isLive(page);
  await page.goBack();
  await expect(heading(page, "Windows 11")).toBeAttached();
  await page.goBack();
  await expect(debian).toBeVisible();

  // A wiped machine is clean and gets the app again.
  await debian.getByRole("button", { name: "Wipe" }).click();
  await page
    .getByRole("alertdialog")
    .getByRole("button", { name: "Wipe" })
    .click();
  await expect(debian).not.toHaveAttribute("data-state", "opened");
  await isIn(debian, "opened");

  await windows.getByRole("button", { name: "Close machine" }).click();
  await page
    .getByRole("alertdialog")
    .getByRole("button", { name: "Close" })
    .click();
  await isIn(windows, "closed");

  await page.getByRole("button", { name: "Add system" }).click();
  await page.getByRole("menuitem", { name: "Ubuntu 26.04" }).click();
  await isIn(card(page, "Ubuntu 26.04"), "opened");

  await page.getByRole("button", { name: "End test" }).click();
  await page
    .getByRole("alertdialog")
    .getByRole("button", { name: "End test" })
    .click();
  await expect(page.getByRole("button", { name: "Open again" })).toBeVisible();
  await page.getByRole("button", { name: "Open again" }).click();
  await isIn(card(page, "Debian 13"), "opened");
});

test("people install it themselves, and the choice stays", async ({
  stack,
  page,
}) => {
  await page.goto("/tests/new");
  await give(page, "Choose files", file("hello.deb"));
  await choose(page, "Debian 13", "Ubuntu 26.04");
  const options = page.getByText("Options", { exact: true });
  const install = page.getByRole("combobox", { name: "Install", exact: true });
  await options.click();
  await expect(install).toHaveText("Install for me");
  await install.click();
  await page.getByRole("option", { name: "Let me do it" }).click();
  await page.getByRole("button", { name: "Open 2 machines" }).click();
  // Nobody saw the app itself, so it is not said to be open.
  const debian = card(page, "Debian 13");
  await expect(debian).toContainText("The installer is open");
  await isIn(debian, "ready");

  const api = client(stack.url);
  const { items } = await api.call<{ items: Test[] }>("GET", "/tests");
  await page.goto(`/tests/new?build=${items[0]!.setup.build}`);
  await options.click();
  await expect(install).toHaveText("Let me do it");
});

test("an app that crashes later says why, and can be uninstalled", async ({
  page,
}) => {
  await page.goto("/tests/new");
  await give(page, "Choose files", file("hello.deb", "hello-crash-later.deb"));
  // The choice of systems changes when the file is there.
  await expect(
    page.getByRole("checkbox", { name: "Windows 11" }),
  ).toBeDisabled();
  await choose(page, "Debian 13", "Ubuntu 26.04");
  await page.getByRole("button", { name: "Open 2 machines" }).click();
  const debian = card(page, "Debian 13");
  await isIn(debian, "opened");
  await isIn(debian, "failed");
  await expect(debian).toContainText("It crashed after 2 seconds");

  await page.getByRole("button", { name: "Open Debian 13" }).click();
  await isLive(page);
  await page.getByRole("button", { name: "Machine details" }).click();
  await page.getByRole("tab", { name: "App", exact: true }).click();
  const name = "hello-crash-later";
  await page.getByRole("button", { name: `Uninstall ${name}` }).click();
  await expect(page.getByText(`${name} is uninstalled`)).toBeVisible();
  await expect(page.getByText("Nothing new is installed")).toBeVisible();
});

test("whoever comes back opens clean machines with two clicks", async ({
  page,
}) => {
  await page.goto("/tests/new");
  await choose(page, "Debian 13", "Windows 11");
  await page.goto("/tests");
  await page.getByRole("button", { name: "New test" }).first().click();
  await page.getByRole("button", { name: "Open 2 machines" }).click();
  await isIn(card(page, "Debian 13"), "ready");
  await isIn(card(page, "Windows 11"), "ready");
});

test("systems without a file for them say so", async ({ page }) => {
  await page.goto("/tests/new");
  await give(page, "Choose files", file("hello.deb"));
  const systems = page.getByRole("group", { name: "Systems" });
  await expect(
    systems.getByRole("checkbox", { name: "Debian 13" }),
  ).toBeEnabled();
  const windows = systems.getByRole("checkbox", { name: "Windows 11" });
  await expect(windows).toBeDisabled();
  await expect(windows).toHaveAccessibleDescription(/.+/);
});

test("picking an app with the keyboard keeps the place", async ({ page }) => {
  await page.goto("/tests/new");
  await give(page, "Choose files", file("hello.deb"));
  await expect(page.getByText("| From a file")).toBeVisible();
  await page.goto("/tests/new");
  await page
    .getByRole("button", { name: /^Hello/ })
    .first()
    .focus();
  await page.keyboard.press("Enter");
  await expect(page.getByText("| From a file")).toBeVisible();
  await page.keyboard.press("Tab");
  await expect(page.locator(":focus")).toHaveAccessibleName(/Hello/);
});

test("a test works with the keyboard alone", async ({ stack, page }) => {
  const { test: made } = await openTest(stack, ["debian-13", "windows-11"]);
  await page.goto(`/tests/${made.id}`);
  await isIn(card(page, "Windows 11"), "ready");
  await page.getByRole("button", { name: "Open Debian 13" }).focus();
  await page.keyboard.press("Enter");
  await isLive(page);
  await page.locator("[data-takes-keys]").focus();
  // Also while the machine takes the keys.
  await page.keyboard.press("Control+Shift+ArrowDown");
  await expect(heading(page, "Windows 11")).toBeAttached();
  await page.keyboard.press("Control+Shift+ArrowDown");
  await expect(heading(page, "Debian 13")).toBeAttached();
  await page.keyboard.press("Control+Shift+N");
  await expect(heading(page, "New test")).toBeAttached();

  // The tree in the sidebar reaches each machine.
  await page.getByRole("treeitem", { name: /Check/ }).focus();
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  await expect(heading(page, "Windows 11")).toBeAttached();
});

test("files go in and come out", async ({ stack, page }) => {
  const { test: made } = await openTest(stack, ["debian-13"]);
  await page.goto(`/tests/${made.id}/${made.machines[0]!.id}`);
  await isLive(page);
  await page.getByRole("button", { name: "Machine details" }).click();
  await page.getByRole("tab", { name: "Files" }).click();
  await give(page, "Send files", file("hello.deb", "tool.deb"));
  await page.getByRole("button", { name: "Copy and install" }).click();
  await expect(page.getByText("tool.deb is installed on")).toBeVisible();
  await page.getByRole("button", { name: "Look again" }).click();
  const download = page.waitForEvent("download");
  await page.getByRole("button", { name: "Download tool.deb" }).click();
  expect((await download).suggestedFilename()).toBe("tool.deb");
});

test("only what shows is streamed", async ({ stack, page }) => {
  const sockets = new Set<object>();
  page.on("websocket", (socket) => {
    if (!socket.url().includes("/screen")) return;
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  const { test: made } = await openTest(stack, ["debian-13", "windows-11"]);
  await page.goto(`/tests/${made.id}`);
  await expect.poll(() => sockets.size).toBe(2);
  await page.getByRole("button", { name: "Open Debian 13" }).click();
  await isLive(page);
  await expect.poll(() => sockets.size).toBe(1);
  await page.getByRole("button", { name: "Apps", exact: true }).click();
  await expect.poll(() => sockets.size).toBe(0);
});

test.describe("with accounts", () => {
  test.use({ dev: false });
  const PASSWORD = "correct horse battery staple";
  const signUp = async (page: Page, name: string) => {
    await page.getByLabel("User name").fill(name);
    await page.getByLabel("Password", { exact: true }).fill(PASSWORD);
    await page.getByLabel("Password again").fill(PASSWORD);
    await page.getByRole("button", { name: "Create account" }).click();
  };

  test("a viewer sees the same live and can't control", async ({
    page,
    browser,
  }) => {
    await page.goto("/");
    await signUp(page, "alex");
    await page.getByRole("button", { name: "Skip for now" }).click();
    await choose(page, "Debian 13", "Windows 11");
    await page.getByRole("button", { name: "Open 2 machines" }).click();
    await isIn(card(page, "Debian 13"), "ready");
    const wall = page.url();

    await page.goto("/settings/people");
    await page.getByLabel("Role", { exact: true }).click();
    await page.getByRole("option", { name: "Viewer" }).click();
    await page.getByRole("button", { name: "Create invite link" }).click();
    const link = await page
      .getByRole("dialog", { name: "One time link" })
      .locator("code")
      .textContent();
    const context = await browser.newContext();
    const viewer = await context.newPage();
    await viewer.goto(link!);
    await signUp(viewer, "vera");
    await expect(heading(viewer, "Tests")).toBeAttached();

    await viewer.goto(wall);
    const seen = card(viewer, "Debian 13");
    await isIn(seen, "ready");
    for (const name of ["Wipe", "Close machine", "Add system", "End test"]) {
      await expect(viewer.getByRole("button", { name })).toHaveCount(0);
    }
    await viewer.getByRole("button", { name: "Open Debian 13" }).click();
    await isLive(viewer);
    const screen = viewer.locator("[data-takes-keys]");
    await expect(screen).toHaveAttribute("data-control", "false");
    const id = viewer.url().split("/").at(-1);
    const refused = await viewer.request.post(
      new URL(`/api/v1/machines/${id}/wipe`, viewer.url()).href,
    );
    expect(refused.status()).toBe(403);
    await viewer.goBack();

    // What one does shows for the other.
    await page.goto(wall);
    await card(page, "Windows 11")
      .getByRole("button", { name: "Close machine" })
      .click();
    await page
      .getByRole("alertdialog")
      .getByRole("button", { name: "Close" })
      .click();
    await isIn(card(viewer, "Windows 11"), "closed");
    await expect(seen).toBeVisible();
    await context.close();
  });
});

test.describe("on a phone", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

  test("the wall is one column and details come from the bottom", async ({
    stack,
    page,
  }) => {
    const { test: made } = await openTest(stack, [
      "debian-13",
      "android-16-phone",
    ]);
    await page.goto(`/tests/${made.id}`);
    const [first, second] = await Promise.all(
      ["Debian 13", "Android 16 phone"].map((name) =>
        card(page, name).boundingBox(),
      ),
    );
    expect(second!.y).toBeGreaterThanOrEqual(first!.y + first!.height);
    expect(first!.x + first!.width).toBeLessThanOrEqual(390);
    await page.getByRole("button", { name: "Open Debian 13" }).click();
    await isLive(page);
    await page.getByRole("button", { name: "Machine details" }).click();
    const details = page.getByRole("complementary", {
      name: "Machine details",
    });
    const box = await details.boundingBox();
    expect(box!.y).toBeGreaterThan(300);
    await details.getByRole("button", { name: "Close" }).click();
    await expect(details).toHaveCount(0);
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth,
    );
    expect(overflow).toBeLessThanOrEqual(0);
  });
});
