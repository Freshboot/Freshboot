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
  await expect(row).toContainText("8 systems");
  await expect(row).toContainText("Its machines are made up");
  // Like something the content security policy blocks.
  expect(errors).toEqual([]);

  await stack.stopHost();
  await expect(row).toContainText("Connection lost");
  await stack.startHost();
  await expect(row.getByText("Connected", { exact: true })).toBeVisible();
});
