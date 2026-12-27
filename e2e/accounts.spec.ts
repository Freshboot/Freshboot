import type { Page } from "@playwright/test";
import { expect, test } from "./lib/stack.ts";

test.use({ dev: false });

const PASSWORD = "correct horse battery staple";

function watchErrors(page: Page) {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => {
    // A request the server turns down is logged by the browser itself.
    if (message.type() !== "error") return;
    if (!message.text().startsWith("Failed to load resource")) {
      errors.push(message.text());
    }
  });
  return errors;
}

async function fillNewAccount(page: Page, name: string) {
  await page.getByLabel("User name").fill(name);
  await page.getByLabel("Password", { exact: true }).fill(PASSWORD);
  await page.getByLabel("Password again").fill(PASSWORD);
  await page.getByRole("button", { name: "Create account" }).click();
}

async function signIn(page: Page, name: string, password = PASSWORD) {
  await page.getByLabel("User name").fill(name);
  await page.getByLabel("Password", { exact: true }).fill(password);
  await page.getByRole("button", { name: "Sign in" }).click();
}

const heading = (page: Page, name: string) =>
  page.getByRole("heading", { level: 1, name });

test("first account, sign out, sign in, invite and role limits", async ({
  page,
  browser,
}) => {
  const errors = watchErrors(page);
  await page.goto("/");
  await expect(heading(page, "Create the first account")).toBeVisible();
  await fillNewAccount(page, "alex");
  // The first run can be skipped.
  await expect(heading(page, "Set up your first system")).toBeVisible();
  await page.getByRole("button", { name: "Skip for now" }).click();
  await expect(heading(page, "New test")).toBeAttached();
  await expect(page).toHaveURL(/\/tests\/new$/);

  // Reload and back keep the place.
  await page.getByRole("button", { name: "Apps", exact: true }).click();
  await page.getByRole("button", { name: "Systems", exact: true }).click();
  await page.reload();
  await expect(heading(page, "Systems")).toBeAttached();
  await expect(page).toHaveURL(/\/systems$/);
  await page.goBack();
  await expect(heading(page, "Apps")).toBeAttached();
  await expect(page).toHaveTitle("Apps | Freshboot");

  await page.getByRole("button", { name: "alex" }).click();
  await page.getByRole("menuitem", { name: "Sign out" }).click();
  await expect(heading(page, "Sign in")).toBeVisible();
  await signIn(page, "alex", "not the password");
  await expect(page.getByRole("alert")).toContainText(
    "The name or the password is wrong",
  );
  await signIn(page, "alex");
  await expect(heading(page, "New test")).toBeAttached();

  // Invite a viewer.
  await page.goto("/settings/people");
  await page.getByLabel("Role", { exact: true }).click();
  await page.getByRole("option", { name: "Viewer" }).click();
  await page.getByRole("button", { name: "Create invite link" }).click();
  const dialog = page.getByRole("dialog", { name: "One time link" });
  const link = await dialog.locator("code").textContent();
  expect(link).toContain("/invite#");
  await dialog.getByRole("button", { name: "Close" }).first().click();

  const other = await browser.newContext();
  const viewer = await other.newPage();
  const viewerErrors = watchErrors(viewer);
  await viewer.goto(link!);
  await expect(heading(viewer, "You are invited")).toBeVisible();
  await fillNewAccount(viewer, "vera");
  await expect(heading(viewer, "Tests")).toBeAttached();
  await expect(viewer.getByRole("button", { name: "New test" })).toHaveCount(0);
  await viewer.goto("/settings/people");
  // What is not for them shows their profile.
  await expect(heading(viewer, "Profile")).toBeAttached();
  await expect(viewer.getByRole("button", { name: "Profile" })).toBeVisible();
  await expect(
    viewer.getByRole("button", { name: "People and invites" }),
  ).toHaveCount(0);
  await expect(viewer.getByRole("button", { name: "Audit log" })).toHaveCount(
    0,
  );

  // The link works once.
  const third = await other.newPage();
  await third.goto(link!);
  await expect(third.getByRole("alert")).toContainText("does not work");

  // Signing the viewer out everywhere ends the session in their browser.
  await page.reload();
  const row = page.getByRole("row").filter({ hasText: "vera" });
  await row.getByRole("button", { name: /actions/i }).click();
  await page.getByRole("menuitem", { name: "Sign out everywhere" }).click();
  await page.getByRole("button", { name: "Sign out everywhere" }).click();
  await expect(heading(viewer, "Your session ended")).toBeVisible({
    timeout: 20_000,
  });
  await viewer.getByRole("button", { name: "Sign in" }).click();
  await signIn(viewer, "vera");
  // Back where they were.
  await expect(viewer).toHaveURL(/\/settings\/people$/);
  await other.close();

  expect(errors).toEqual([]);
  expect(viewerErrors).toEqual([]);
});

test("settings save as they change, and the password can change", async ({
  page,
}) => {
  const errors = watchErrors(page);
  await page.goto("/");
  await fillNewAccount(page, "alex");
  await expect(heading(page, "Set up your first system")).toBeVisible();

  await page.goto("/settings/limits");
  const total = page.getByLabel("Machines in total");
  await total.fill("12");
  await total.press("Enter");
  await expect(page.getByText("Saved")).toBeVisible();
  await page.reload();
  await expect(total).toHaveValue("12");

  await page.goto("/settings/audit");
  await expect(
    page.getByRole("cell", { name: "settings.changed" }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Check the log" }).click();
  await expect(page.getByText(/nothing was changed/)).toBeVisible();

  await page.goto("/settings/keys");
  await page.getByLabel("Name").fill("build server");
  await page.getByRole("button", { name: "Create key" }).click();
  const dialog = page.getByRole("dialog", { name: "Your new key" });
  await expect(dialog.locator("code")).toContainText("fbk_");
  await dialog.getByRole("button", { name: "Close" }).first().click();
  await page.getByRole("button", { name: "Delete build server" }).click();
  await page.getByRole("button", { name: "Delete", exact: true }).click();
  await expect(page.getByText("No API keys")).toBeVisible();

  const next = "another long passphrase here";
  await page.goto("/settings/password");
  await page.getByLabel("Current password").fill(PASSWORD);
  await page.getByLabel("New password").fill(next);
  await page.getByLabel("Password again").fill(next);
  await page.getByRole("button", { name: "Change password" }).click();
  await expect(page.getByText(/Password changed/)).toBeVisible();
  await page.getByRole("button", { name: "alex" }).click();
  await page.getByRole("menuitem", { name: "Sign out" }).click();
  await signIn(page, "alex", next);
  await expect(heading(page, "New test")).toBeAttached();
  expect(errors).toEqual([]);
});
