import fs from "node:fs";
import type { Browser, Page } from "@playwright/test";
import { codeAt, stepAt } from "../src/backend/auth/totp.ts";
import { startProvider } from "../src/backend/tests/lib/provider.ts";
import { expect, test } from "./lib/stack.ts";

test.use({ dev: false });

const PASSWORD = "correct horse battery staple";

const heading = (page: Page, name: string) =>
  page.getByRole("heading", { level: 1, name });

async function api(page: Page, method: string, route: string, data?: object) {
  const answer = await page.request.fetch(`/api/v1${route}`, { method, data });
  expect(answer.ok(), `${method} ${route}`).toBe(true);
  return answer.status() === 204 ? undefined : answer.json();
}

/** The first account, with its own page. */
async function asAdmin(page: Page) {
  await api(page, "POST", "/auth/setup", {
    username: "root",
    password: PASSWORD,
  });
  await page.goto("/settings/sign-in");
}

/** A second person, in a browser of their own. */
async function person(admin: Page, browser: Browser, username: string) {
  const { link } = await api(admin, "POST", "/invites", { role: "member" });
  const context = await browser.newContext({
    baseURL: new URL(admin.url()).origin,
  });
  const page = await context.newPage();
  const token = new URL(link, admin.url()).hash.slice(1);
  await api(page, "POST", "/auth/invite", {
    token,
    username,
    password: PASSWORD,
  });
  return page;
}

async function signIn(page: Page, name: string) {
  await page.goto("/");
  await page.getByLabel("User name").fill(name);
  await page.getByLabel("Password", { exact: true }).fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
}

async function signOut(page: Page) {
  await api(page, "POST", "/auth/sign-out");
}

async function menu(page: Page, name: string, item: string) {
  await page.getByRole("button", { name: `What to do with ${name}` }).click();
  await page.getByRole("menuitem", { name: item }).click();
}

test("codes that a role needs, a backup code and a reset by an admin", async ({
  page,
  browser,
}) => {
  await asAdmin(page);
  const mia = await person(page, browser, "mia");
  await page.getByRole("checkbox", { name: "Member" }).click();
  await expect(page.getByText("Saved")).toBeVisible();

  // It counts from the next sign in on.
  await signOut(mia);
  await signIn(mia, "mia");
  await expect(heading(mia, "Set up two step codes")).toBeVisible();
  expect(await (await mia.request.get("/api/v1/tests")).status()).toBe(401);
  const secret = await mia.locator("code").textContent();
  const code = (later = 0) => codeAt(secret!, stepAt(Date.now()) + later);
  await mia.getByLabel("Code", { exact: true }).fill("000000");
  await mia.getByRole("button", { name: "Turn on" }).click();
  await expect(mia.getByRole("alert")).toBeVisible();
  await mia.getByLabel("Code", { exact: true }).fill(code());
  await mia.getByRole("button", { name: "Turn on" }).click();
  await expect(mia.getByText("Save these backup codes")).toBeVisible();
  const backup = (await mia.locator("code").textContent())!.split("\n");
  expect(backup).toHaveLength(10);
  await mia.getByRole("button", { name: "I saved them" }).click();
  await expect(heading(mia, "New test")).toBeAttached();

  // A code from the app, then a backup code, which works once.
  await signOut(mia);
  await signIn(mia, "mia");
  await expect(heading(mia, "Type a code")).toBeVisible();
  const field = mia.getByLabel("Code", { exact: true });
  const go = mia.getByRole("button", { name: "Sign in", exact: true });
  await field.fill(code(1));
  await go.click();
  await expect(heading(mia, "New test")).toBeAttached();
  await signOut(mia);
  await signIn(mia, "mia");
  await field.fill(backup[0]!);
  await go.click();
  await expect(heading(mia, "New test")).toBeAttached();
  await mia.goto("/settings/password");
  await expect(mia.getByText("On, with 9 backup codes left")).toBeVisible();
  await expect(mia.getByRole("button", { name: "Turn off" })).toHaveCount(0);
  await signOut(mia);
  await signIn(mia, "mia");
  await field.fill(backup[0]!);
  await go.click();
  await expect(mia.getByRole("alert")).toBeVisible();

  // Without the phone and the codes an admin helps.
  await page.goto("/settings/people");
  await page.getByRole("cell", { name: "mia" }).click();
  await menu(page, "mia", "Reset two step codes");
  await page.getByRole("button", { name: "Reset two step codes" }).click();
  await expect(page.getByText("Two step codes reset")).toBeVisible();
  // The password was right a moment ago, which still counts.
  await mia.reload();
  await expect(heading(mia, "Set up two step codes")).toBeVisible();
  await mia.context().close();
});

test("own codes can be turned on and off", async ({ page }) => {
  await asAdmin(page);
  await page.goto("/settings/password");
  await page.getByRole("button", { name: "Set up codes" }).click();
  await page.getByLabel("Password", { exact: true }).fill(PASSWORD);
  await page.getByRole("button", { name: "Next" }).click();
  const secret = await page.locator("code").textContent();
  const field = page.getByLabel("Code", { exact: true });
  await field.fill(codeAt(secret!, stepAt(Date.now())));
  await page.getByRole("button", { name: "Turn on" }).click();
  await page.getByRole("button", { name: "I saved them" }).click();
  await expect(page.getByText("On, with 10 backup codes left")).toBeVisible();
  await page.getByRole("button", { name: "Turn off" }).click();
  await field.fill(codeAt(secret!, stepAt(Date.now()) + 1));
  await page.getByRole("button", { name: "Turn off" }).click();
  await expect(
    page.getByRole("button", { name: "Set up codes" }),
  ).toBeVisible();
});

test("single sign on from the form to a sign in without passwords", async ({
  page,
  browser,
}) => {
  const provider = await startProvider();
  try {
    await asAdmin(page);
    const allow = page.getByRole("switch", { name: "Sign in with a password" });

    // Nobody can lock everyone out before it worked.
    await allow.click();
    await expect(page.getByText(/single sign on first/).last()).toBeVisible();
    await expect(allow).toBeChecked();

    await page.getByRole("button", { name: "Add provider" }).click();
    await page.getByLabel("Name", { exact: true }).fill("Company");
    await expect(page.locator("code")).toContainText(
      "/api/v1/auth/sso/login/callback",
    );
    await page.getByLabel("Issuer").fill(`${provider.base}/wrong`);
    await page.getByLabel("Client id").fill(provider.settings.clientId);
    await page.getByLabel("Client secret").fill(provider.settings.clientSecret);
    await page.getByRole("button", { name: "Test", exact: true }).click();
    const results = page.locator("[data-slot=section-card]", {
      hasText: "Test result",
    });
    await expect(results).toContainText("Problem");
    await page.getByLabel("Issuer").fill(provider.base);
    await page.getByRole("button", { name: "Test", exact: true }).click();
    await expect(results).toContainText("Fine");
    await expect(results).not.toContainText("Problem");
    await page.getByRole("switch", { name: "Make accounts" }).click();
    await page.getByLabel("Member groups").fill("testers");
    await page.getByRole("button", { name: "Save" }).click();
    await expect(page.getByText("0 accounts")).toBeVisible();

    // Somebody new gets the role of their group.
    provider.state.person = {
      sub: "7",
      preferred_username: "nora",
      groups: ["testers"],
    };
    const context = await browser.newContext({
      baseURL: new URL(page.url()).origin,
    });
    const nora = await context.newPage();
    await nora.goto("/");
    const there = nora.getByRole("button", { name: "Sign in with Company" });
    await there.click();
    await expect(heading(nora, "New test")).toBeAttached();
    const { me } = await api(nora, "GET", "/auth");
    expect(me.user).toMatchObject({ username: "nora", role: "member" });

    // The admin links their own account, and then passwords can go.
    provider.state.person = { sub: "1", groups: [] };
    await page.goto("/settings/password");
    await page.getByRole("button", { name: "Link Company" }).click();
    await page.getByLabel("Password", { exact: true }).fill(PASSWORD);
    await page.getByRole("button", { name: "Next" }).click();
    await expect(page.getByText("The account is linked")).toBeVisible();
    await signOut(page);
    await page.goto("/");
    await page.getByRole("button", { name: "Sign in with Company" }).click();
    await expect(heading(page, "New test")).toBeAttached();
    await page.goto("/settings/sign-in");
    await allow.click();
    await expect(page.getByText("Saved")).toBeVisible();

    await signOut(nora);
    await nora.goto("/");
    await expect(there).toBeVisible();
    await expect(nora.getByLabel("User name")).toHaveCount(0);

    // The provider says no, and the page says so.
    provider.state.person = { sub: "8", preferred_username: "eve" };
    await api(page, "PUT", "/sso/providers/login", {
      ...provider.settings,
      createAccounts: false,
    });
    await there.click();
    await expect(nora.getByRole("alert")).toContainText(
      "There is no account for you here",
    );
    await context.close();
  } finally {
    provider.close();
  }
});

test("a person, what they leave behind, and the audit log", async ({
  page,
  browser,
}) => {
  await asAdmin(page);
  const mia = await person(page, browser, "mia");
  await api(mia, "POST", "/builds", { link: "https://a.example", as: "web" });
  await api(mia, "POST", "/keys", { name: "from mia", role: "member" });

  await page.goto("/settings/people");
  await page.getByRole("cell", { name: "mia" }).click();
  await expect(page.getByText("from mia")).toBeVisible();
  await expect(page.getByText("Last seen")).toBeVisible();
  await menu(page, "mia", "Delete");
  const dialog = page.getByRole("dialog", { name: "Delete mia?" });
  await expect(dialog).toContainText("1 app and 0 tests");
  await dialog.getByLabel("Apps and tests").click();
  await page.getByRole("option", { name: "Give to somebody" }).click();
  await dialog.getByLabel("Give to").click();
  await page.getByRole("option", { name: "root" }).click();
  await dialog.getByRole("button", { name: "Delete" }).click();
  await expect(page).toHaveURL(/\/settings\/people$/);
  await expect(page.getByText("Account deleted")).toBeVisible();
  const { items } = await api(page, "GET", "/apps");
  expect(items).toHaveLength(1);
  expect((await mia.request.get("/api/v1/apps")).status()).toBe(401);
  await mia.context().close();

  await page.goto("/settings/audit");
  await page.getByLabel("Action", { exact: true }).click();
  await page.getByRole("option", { name: "account.deleted" }).click();
  await expect(page.getByRole("row")).toHaveCount(2);
  const file = page.waitForEvent("download");
  await page.getByRole("button", { name: "JSON lines" }).click();
  const saved = await (await file).path();
  const lines = fs.readFileSync(saved, "utf8").trim().split("\n");
  expect(lines).toHaveLength(1);
  expect(JSON.parse(lines[0]!)).toMatchObject({ action: "account.deleted" });
});
