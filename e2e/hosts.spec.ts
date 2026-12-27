import { expect, test } from "./lib/stack.ts";

test("the hosts page follows the host live", async ({ page, stack }) => {
  await page.goto("/");
  const row = page.getByRole("listitem");
  await expect(row).toContainText("This server");
  await expect(row.getByText("Connected", { exact: true })).toBeVisible();
  await expect(row).toContainText("8 systems");
  await expect(row).toContainText("Its machines are made up");

  await stack.stopHost();
  await expect(row).toContainText("Connection lost");
  await stack.startHost();
  await expect(row.getByText("Connected", { exact: true })).toBeVisible();
});
