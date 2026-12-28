import type { Page } from "@playwright/test";
import { client } from "./lib/client.ts";
import { expect, test } from "./lib/stack.ts";

test("the hosts page follows the host live", async ({ page, stack }) => {
  const errors: string[] = [];
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text());
  });
  await page.goto("/systems");
  const row = page.getByRole("listitem").filter({ hasText: "This server" });
  await expect(row).toContainText("This server");
  await expect(row.getByText("Connected", { exact: true })).toBeVisible();
  await expect(row).toContainText("8 systems built");
  await expect(row).toContainText("Its machines are made up");
  // Like something the content security policy blocks.
  expect(errors).toEqual([]);

  await stack.stopHost();
  await expect(row).toContainText("Connection lost");
  await stack.startHost();
  await expect(row.getByText("Connected", { exact: true })).toBeVisible();
});

/** Fills in the form and gives the code out of the command. */
async function createJoin(page: Page, name: string) {
  await page.getByLabel("Name").fill(name);
  await page.getByRole("button", { name: "Create the command" }).click();
  const command = page.getByText(/^docker run -d/);
  await expect(command).toContainText("FRESHBOOT_MODE=host");
  await expect(command).toContainText(
    `FRESHBOOT_SERVER=${page.url().split("/systems")[0]}`,
  );
  const code = /FRESHBOOT_JOIN_CODE=(\S+)/.exec(await command.innerText())?.[1];
  await expect(page.getByText("Waiting for the host")).toBeVisible();
  return code!;
}

const rowOf = (page: Page, name: string) =>
  page
    .getByRole("listitem")
    .filter({ has: page.getByRole("heading", { level: 3, name }) });
const act = async (page: Page, host: string, action: string) => {
  await page.getByRole("button", { name: `What to do with ${host}` }).click();
  await page.getByRole("menuitem", { name: action }).click();
};

test("a second host joins, takes a test and is removed", async ({
  page,
  stack,
}) => {
  await page.goto("/systems");
  await page.getByRole("button", { name: "Add a host" }).click();
  const code = await createJoin(page, "Second");

  // Somebody who left the page still sees that it is open.
  await page.goto("/systems");
  await expect(page.getByText("Waits for a host")).toBeVisible();
  await page.getByRole("button", { name: "Stop waiting for Second" }).click();
  await expect(page.getByText("Waits for a host")).toBeHidden();
  const cancelled = await page.request.post("/host/v1/join", {
    data: { code, publicKey: "A".repeat(43) },
  });
  expect(cancelled.ok()).toBe(false);

  await page.getByRole("button", { name: "Add a host" }).click();
  await stack.addHost("Second", await createJoin(page, "Second"));
  await expect(page.getByText("The host is connected")).toBeVisible();
  await expect(
    page.getByText("The code was used from 127.0.0.1"),
  ).toBeVisible();
  await page.getByRole("button", { name: "Build systems on it" }).click();
  const second = rowOf(page, "Second");
  // The hosts must not push the systems away on a phone.
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.getByText("Android 17 tablet")).toBeInViewport();
  await page.setViewportSize({ width: 1280, height: 720 });
  await expect(second.getByText("Connected", { exact: true })).toBeVisible();
  await expect(second.getByRole("meter")).toHaveCount(3);

  // With two hosts people can pick one, and see where a machine is.
  await page.goto("/tests/new");
  await page
    .getByRole("group", { name: "Systems" })
    .getByRole("checkbox", { name: "Debian 13" })
    .click();
  await page.getByText("Options", { exact: true }).click();
  await page.getByRole("combobox", { name: "Host" }).click();
  await page.getByRole("option", { name: "Second" }).click();
  await page.getByRole("button", { name: /^Open/ }).click();
  await expect(page).toHaveURL(/\/tests\/[^/]+/);
  await expect(page.locator("main")).toContainText("Second");
  // On the narrow card of a phone the name gets a line, not one letter of it.
  await page.getByRole("button", { name: "Add system" }).click();
  await page.getByRole("menuitem", { name: "Android 17 phone" }).click();
  const phone = page.getByRole("group", { name: "Android 17 phone" });
  await expect(phone).toContainText("Ready in");
  const place = await phone.getByText("Second", { exact: true }).boundingBox();
  expect(place!.width).toBeGreaterThan(90);

  await page.goto("/systems");
  await expect(second).toContainText("3 machines open");
  await act(page, "Second", "Turn off");
  await expect(second).toContainText("Turned off");
  await act(page, "Second", "Turn on");
  await expect(second.getByText("Turned off")).toBeHidden();

  await act(page, "Second", "Change name and limit");
  await page.getByRole("dialog").getByLabel("Name").fill("Third");
  await page.getByRole("dialog").getByLabel("Most machines").fill("3");
  await page.getByRole("button", { name: "Save" }).click();
  await expect(rowOf(page, "Third")).toContainText("At most 3 at once");

  await act(page, "Third", "Remove");
  await expect(page.getByRole("alertdialog")).toContainText(
    "3 open machines on it close",
  );
  await page.getByRole("button", { name: "Remove", exact: true }).click();
  await expect(rowOf(page, "Third")).toBeHidden();
});

test.describe("without a host of its own", () => {
  test.use({ builtinHost: false });

  test("the server leads to adding one, and runs machines there", async ({
    page,
    stack,
  }) => {
    await page.goto("/welcome");
    await page.getByRole("button", { name: "Add a host" }).click();
    await stack.addHost("Only", await createJoin(page, "Only"));
    await expect(page.getByText("The host is connected")).toBeVisible();

    const api = client(stack.url);
    const { machines } = await api.open({
      name: "Elsewhere",
      systems: [{ system: "debian-13" }],
    });
    await expect.poll(() => api.state(machines[0]!.id)).toBe("ready");
  });
});
