import type { Page } from "@playwright/test";
import { expect, test } from "./lib/stack.ts";

// A fake host with nothing built yet, where a build takes 20 seconds.
test.use({ emptyHost: true });

const heading = (page: Page, name: string) =>
  page.getByRole("heading", { level: 1, name });
/** The step the build is in. */
const step = (page: Page) => page.locator("[aria-current=step]");
const log = (page: Page) => page.getByRole("log", { name: "Log" });

async function build(page: Page, system: string) {
  await page.goto("/tests/new");
  await page.getByRole("button", { name: `Build ${system}` }).click();
  const dialog = page.getByRole("dialog", { name: `Build ${system}` });
  await dialog.getByRole("button", { name: "Build", exact: true }).click();
}

test.describe("on a new server", () => {
  test.use({ dev: false });

  test("the first run leads to an open machine", async ({ page }) => {
    test.setTimeout(90_000);
    await page.goto("/");
    await page.getByLabel("User name").fill("alex");
    await page.getByLabel("Password", { exact: true }).fill("correct horse");
    await page.getByLabel("Password again").fill("correct horse");
    await page.getByRole("button", { name: "Create account" }).click();

    await expect(heading(page, "Set up your first system")).toBeVisible();
    await expect(page.getByText("This host is fake")).toBeVisible();
    // The quickest one is chosen already.
    const debian = page.getByRole("checkbox", { name: "Debian 13" });
    await expect(debian).toBeChecked();
    await expect(debian).toContainText("GB memory per machine");
    await page.getByRole("button", { name: "Build", exact: true }).click();

    await expect(page).toHaveURL(/\/systems\/debian-13$/);
    await expect(step(page)).toBeVisible();
    await expect(log(page)).not.toBeEmpty();

    // Leaving and closing the page loses nothing.
    await page.goto("about:blank");
    await page.goto("/systems/debian-13");
    await expect(step(page)).toBeVisible();
    await page.reload();
    await expect(step(page)).toBeVisible();
    await expect(page.getByRole("img", { name: /Screen of/ })).toHaveAttribute(
      "data-phase",
      "live",
      { timeout: 20_000 },
    );

    const open = page.getByRole("button", { name: "Open a machine" });
    await expect(open).toBeVisible({ timeout: 40_000 });
    await open.click();
    await expect(page).toHaveURL(/\/tests\/[^/]+\/[^/]+$/);
  });
});

test("a build can be cancelled and started again", async ({ page }) => {
  // An id with a dot, so a reload also asks the server for such a page.
  await build(page, "Ubuntu 26.04");
  await expect(step(page)).toBeVisible();
  await page.getByRole("button", { name: "Cancel the build" }).click();
  await expect(page.getByText("Not built yet")).toBeVisible();
  await page.reload();
  await expect(page.getByText("Not built yet")).toBeVisible();
  await page.getByRole("button", { name: "Build", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: "Build", exact: true }).click();
  await expect(step(page)).toBeVisible();
});

test("a failed build says why and can be tried again", async ({ page }) => {
  test.setTimeout(90_000);
  await build(page, "Fedora 45");
  const reason = "The installer could not download its packages";
  await expect(page.getByText(`The build failed: ${reason}`)).toBeVisible({
    timeout: 30_000,
  });
  await expect(log(page)).toContainText(reason);
  // It is there for whoever looks later.
  await page.goto("/systems");
  await expect(
    page.getByRole("row", { name: /Fedora 45.*Build failed/ }),
  ).toBeVisible();
  await expect(page.getByText(reason)).toBeVisible();
  await page.getByRole("button", { name: "Show the log" }).click();

  await page.getByRole("button", { name: "Try again" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: "Build", exact: true }).click();
  await expect(
    page.getByRole("button", { name: "Open a machine" }),
  ).toBeVisible({ timeout: 40_000 });
});

test("a license is asked for once, with who and when", async ({ page }) => {
  await page.goto("/systems/windows-11");
  await expect(page.getByText("Not built yet")).toBeVisible();
  await expect(log(page)).toHaveCount(0);
  await page.goto("/tests/new");
  await page.getByRole("button", { name: "Build Windows 11" }).click();
  const dialog = page.getByRole("dialog", { name: "Build Windows 11" });
  const start = dialog.getByRole("button", { name: "Build", exact: true });
  await expect(start).toBeDisabled();
  await dialog
    .getByRole("checkbox", { name: /responsible for the license/ })
    .click();
  await start.click();
  await page.getByRole("button", { name: "Cancel the build" }).click();

  await page.getByRole("button", { name: "Build", exact: true }).click();
  await expect(dialog.getByText(/^Accepted by /)).toBeVisible();
  await expect(dialog.getByRole("checkbox")).toHaveCount(0);
  await expect(start).toBeEnabled();
});

test("Windows is built from an own ISO or the evaluation", async ({ page }) => {
  test.setTimeout(120_000);
  await page.goto("/tests/new");
  await page.getByRole("button", { name: "Build Windows 11" }).click();
  const dialog = page.getByRole("dialog", { name: "Build Windows 11" });
  const start = dialog.getByRole("button", { name: "Build", exact: true });
  const from = dialog.getByRole("combobox", {
    name: "Where Windows comes from",
  });
  const pick = async (choice: string) => {
    await from.click();
    await page.getByRole("option", { name: choice }).click();
  };
  await dialog
    .getByRole("checkbox", { name: /responsible for the license/ })
    .click();

  await pick("My own ISO");
  // Without a file there is nothing to build from.
  await expect(start).toBeDisabled();
  const chooser = page.waitForEvent("filechooser");
  await dialog.getByRole("button", { name: "Upload an ISO" }).click();
  await (
    await chooser
  ).setFiles({
    name: "Win11.iso",
    mimeType: "application/octet-stream",
    buffer: Buffer.alloc(100_000, 1),
  });
  await expect(dialog.getByText("Win11.iso")).toBeVisible();
  await dialog.getByLabel("Product key (optional)").fill("abc");
  await expect(start).toBeDisabled();
  await dialog
    .getByLabel("Product key (optional)")
    .fill("aaaaa-bbbbb-ccccc-ddddd-eeeee");
  await start.click();
  await expect(page.getByText("My own ISO | Win11.iso")).toBeVisible({
    timeout: 40_000,
  });

  await page.getByRole("button", { name: "Build again" }).click();
  await pick("The 90 day evaluation");
  await start.click();
  await expect(page.getByText(/^Evaluation, \d+ days left$/)).toBeVisible({
    timeout: 40_000,
  });
});
