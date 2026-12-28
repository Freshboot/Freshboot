import type { Browser, Page } from "@playwright/test";
import { expect, test, type Stack } from "./lib/stack.ts";
import type { Build } from "../src/types/apps.ts";
import type { CreatedShare, NewShare } from "../src/types/share.ts";
import type { Test } from "../src/types/tests.ts";
import type { z } from "zod";

test.use({ dev: false, permissions: ["clipboard-read", "clipboard-write"] });

const PASSWORD = "correct horse battery staple";
const surface = (page: Page) => page.locator("[data-takes-keys]");
const isLive = (page: Page) =>
  expect(surface(page)).toHaveAttribute("data-phase", "live", {
    timeout: 15_000,
  });
const controls = (page: Page, yes: boolean) =>
  expect(surface(page)).toHaveAttribute("data-control", String(yes));
const ended = (page: Page) =>
  page.getByRole("heading", { name: "This link has ended" });

/** The first account, signed in on the page, and the API as that person. */
async function owner(page: Page, stack: Stack) {
  const api = async <T>(method: string, path: string, data?: object) => {
    const answer = await page.request.fetch(`${stack.url}/api/v1${path}`, {
      method,
      data,
    });
    if (!answer.ok()) throw new Error(`${path}: ${await answer.text()}`);
    return (answer.status() === 204 ? null : await answer.json()) as T;
  };
  await api("POST", "/auth/setup", { username: "alex", password: PASSWORD });
  return {
    api,
    async open(systems: string[]) {
      const made = await api<Test>("POST", "/tests", {
        name: "Check",
        systems: systems.map((system) => ({ system })),
      });
      const states = async () =>
        (await api<Test>("GET", `/tests/${made.id}`)).machines
          .map(({ state }) => state.state)
          .join();
      await expect
        .poll(states, { timeout: 15_000 })
        .toBe(systems.map(() => "ready").join());
      return made;
    },
    async link(terms: z.input<typeof NewShare>) {
      const made = await api<z.infer<typeof CreatedShare>>(
        "POST",
        "/shares",
        terms,
      );
      return { id: made.share.id, url: new URL(made.link, stack.url).href };
    },
  };
}

/** Another browser where nobody is signed in. */
async function stranger(browser: Browser, url: string) {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto(url);
  return page;
}

test("a guest watches, asks for control, gets it and is cut off", async ({
  page,
  stack,
  browser,
}) => {
  const lines: string[] = [];
  const write = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((text: string, ...more: []) => {
    lines.push(String(text));
    return write(text, ...more);
  }) as typeof process.stdout.write;

  const me = await owner(page, stack);
  const made = await me.open(["debian-13"]);
  await page.goto(`/tests/${made.id}/${made.machines[0]!.id}`);
  await isLive(page);
  await controls(page, true);

  // The dialog, one choice, and the link is in the clipboard.
  await page.getByRole("button", { name: "Share", exact: true }).click();
  await page.getByRole("combobox", { name: "People can" }).click();
  await page.getByRole("option", { name: "Watch and control" }).click();
  await page.getByRole("button", { name: "Copy link" }).click();
  await expect(page.getByRole("img", { name: /QR code/ })).toBeVisible();
  // The address of the test server is no use to anybody else.
  await expect(page.getByRole("alert")).toContainText("Only this computer");
  const link = await page.evaluate(() => navigator.clipboard.readText());
  const token = new URL(link).hash.slice(1);
  expect(token.length).toBeGreaterThan(40);
  await page.keyboard.press("Escape");

  const context = await browser.newContext();
  const guest = await context.newPage();
  const sent: string[] = [];
  guest.on("request", (request) => {
    sent.push(request.url(), request.headers()["referer"] ?? "");
  });
  await guest.goto(link);
  await isLive(guest);
  await controls(guest, false);
  expect(new URL(guest.url()).hash).toBe("");
  await expect(guest.getByText("Shared by alex")).toBeVisible();

  // A name of their own shows up for the others.
  await guest.getByRole("button", { name: "Your name is Guest" }).click();
  await guest.getByRole("textbox", { name: "Your name" }).fill("Sam");
  await guest.getByRole("button", { name: "Save" }).click();
  await expect(
    guest.getByRole("button", { name: "Your name is Sam" }),
  ).toBeVisible();
  await page.getByRole("button", { name: "2 people here" }).click();
  await expect(page.getByRole("dialog").getByText("Sam")).toBeVisible();
  await page.keyboard.press("Escape");

  await guest.getByRole("button", { name: "Ask for control" }).click();
  await expect(guest.getByText("You asked alex for control")).toBeVisible();
  await expect(page.getByText("Sam asks for control")).toBeVisible();
  await controls(guest, false);
  await page.getByRole("button", { name: "Give control" }).click();
  await controls(guest, true);
  await controls(page, false);
  await page.getByRole("button", { name: "Take over" }).click();
  await controls(page, true);
  await controls(guest, false);

  // Ending the link cuts the picture that is open.
  await page.getByRole("button", { name: "Share", exact: true }).click();
  await page.getByRole("button", { name: /^End link/ }).click();
  const start = Date.now();
  await page
    .getByRole("alertdialog")
    .getByRole("button", { name: "End link" })
    .click();
  await expect(surface(guest)).toHaveCount(0, { timeout: 1000 });
  expect(Date.now() - start).toBeLessThan(1500);
  await expect(ended(guest)).toBeVisible();
  await guest.goto(link);
  await expect(ended(guest)).toBeVisible();

  process.stdout.write = write;
  const seen = sent.filter((one) => one.includes(token));
  // Only the address of the page itself, whose # part no server ever gets.
  expect(seen.filter((one) => !one.startsWith(link))).toEqual([]);
  expect(lines.join("")).not.toContain(token);
  await context.close();
});

test("the wall of a test leads to its result, without the logs", async ({
  page,
  stack,
  browser,
}) => {
  const me = await owner(page, stack);
  const made = await me.open(["debian-13", "windows-11"]);
  const { url } = await me.link({
    kind: "live",
    test: made.id,
    after: ["screenshots", "video"],
  });
  const guest = await stranger(browser, url);
  const card = guest.getByRole("group", { name: "Debian 13" });
  await expect(card.locator("[data-phase=live]")).toBeVisible({
    timeout: 15_000,
  });
  await card.getByRole("button", { name: "Open Debian 13" }).click();
  await isLive(guest);
  await expect(guest.getByRole("button", { name: "Take control" })).toHaveCount(
    0,
  );

  await me.api("POST", `/tests/${made.id}/close`);
  await expect(guest.getByRole("tab", { name: "Screenshots" })).toBeVisible({
    timeout: 15_000,
  });
  await expect(guest.getByRole("tab", { name: "Logs" })).toHaveCount(0);
  await guest.getByRole("tab", { name: "Screenshots" }).click();
  await expect(
    guest.locator("[data-slot=screenshots] img").first(),
  ).toBeVisible();
  await guest.context().close();
});

test("a link to a build opens clean machines as often as it may", async ({
  page,
  stack,
  browser,
}) => {
  const me = await owner(page, stack);
  await me.api("PATCH", "/settings", { "sharing.freshForAnyone": true });
  const build = await me.api<Build>("POST", "/builds", {
    link: "https://app.example",
    as: "web",
  });
  const terms: z.input<typeof NewShare> & { kind: "fresh" } = {
    kind: "fresh",
    build: build.id,
    systems: ["debian-13"],
    atOnce: 1,
    starts: 1,
  };
  const { url } = await me.link({ ...terms, anyone: true });
  const guest = await stranger(browser, url);
  await guest.getByRole("button", { name: "Open 1 machine" }).click();
  await isLive(guest);
  await controls(guest, true);
  await guest.getByRole("button", { name: "Close", exact: true }).click();
  await guest
    .getByRole("alertdialog")
    .getByRole("button", { name: "Close" })
    .click();
  await guest.getByRole("button", { name: "Open 1 machine" }).click();
  await expect(guest.getByRole("alert")).toContainText(
    "can't open more machines",
  );

  // Without that choice it asks for an account first.
  const closed = await me.link(terms);
  await guest.goto(closed.url);
  await expect(guest.getByText("for people with an account")).toBeVisible();
  await guest.getByLabel("User name").fill("alex");
  await guest.getByLabel("Password", { exact: true }).fill(PASSWORD);
  await guest.getByRole("button", { name: "Sign in" }).click();
  await expect(
    guest.getByRole("button", { name: "Open 1 machine" }),
  ).toBeVisible();
  await guest.context().close();
});

test("a password is asked for, and an unknown link says nothing", async ({
  page,
  stack,
  browser,
}) => {
  const me = await owner(page, stack);
  const made = await me.open(["debian-13"]);
  const { url } = await me.link({
    kind: "live",
    test: made.id,
    password: "open sesame",
  });
  const guest = await stranger(browser, url);
  const field = guest.getByLabel("Password", { exact: true });
  await field.fill("something else");
  await guest.getByRole("button", { name: "Open" }).click();
  await expect(guest.getByRole("alert")).toContainText("password is wrong");
  await expect(guest.getByText("Check")).toHaveCount(0);
  await field.fill("open sesame");
  await guest.getByRole("button", { name: "Open" }).click();
  await isLive(guest);
  await guest.goto(`${stack.url}/s#nothing`);
  await expect(ended(guest)).toBeVisible();
  await guest.context().close();
});
