import type { Page } from "@playwright/test";
import { expect, test } from "./lib/stack.ts";

const heading = (page: Page, name: string) =>
  page.getByRole("heading", { level: 1, name });

const dark = (page: Page) =>
  page.evaluate(() => document.documentElement.classList.contains("dark"));

test("find, theme change and a hidden sidebar stay after reload", async ({
  page,
}) => {
  await page.emulateMedia({ colorScheme: "dark" });
  await page.goto("/tests");
  await expect(heading(page, "Tests")).toBeAttached();

  await page.keyboard.press("Control+k");
  await page.getByRole("combobox", { name: "Find anything" }).fill("look");
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/\/settings\/look$/);

  expect(await dark(page)).toBe(true);
  await page.getByLabel("Theme", { exact: true }).click();
  await page.getByRole("option", { name: "Light", exact: true }).click();
  await expect.poll(() => dark(page)).toBe(false);
  await page.reload();
  await expect(heading(page, "Look")).toBeAttached();
  expect(await dark(page)).toBe(false);

  await page.getByRole("button", { name: "Hide the sidebar" }).click();
  await page.reload();
  await page.getByRole("button", { name: "Show the sidebar" }).click();
  await expect(
    page.getByRole("button", { name: "Hide the sidebar" }),
  ).toBeVisible();
});

test("every page keeps its place after a reload and back", async ({
  page,
  request,
}) => {
  // The fake host may still be on its way in.
  let systems: { id: string }[] = [];
  await expect
    .poll(async () => {
      const response = await request.get("/api/v1/systems");
      ({ items: systems } = (await response.json()) as {
        items: { id: string }[];
      });
      return systems.length;
    })
    .toBeGreaterThan(0);
  const created = await request.post("/api/v1/tests", {
    data: { name: "Release check", systems: [{ system: systems[0]!.id }] },
  });
  const { id } = (await created.json()) as { id: string };
  const response = await request.get(`/api/v1/tests/${id}`);
  const { machines } = (await response.json()) as {
    machines: { id: string; system: { name: string } }[];
  };
  const machine = machines[0]!;
  const places: [string, string][] = [
    ["/tests", "Tests"],
    [`/tests/${id}`, "Release check"],
    [`/tests/${id}/${machine.id}`, machine.system.name],
    ["/apps", "Apps"],
    ["/results", "Results"],
    ["/systems", "Systems"],
    ["/settings/profile", "Profile"],
    ["/settings/keys", "API keys"],
    ["/settings/audit", "Audit log"],
  ];
  for (const [path, title] of places) {
    await page.goto(path);
    await expect(heading(page, title)).toBeAttached();
    await page.reload();
    await expect(heading(page, title)).toBeAttached();
    await expect(page).toHaveURL(new RegExp(`${path}$`));
  }
  for (const [path, title] of places.slice(0, -1).reverse()) {
    await page.goBack();
    await expect(page).toHaveURL(new RegExp(`${path}$`));
    await expect(heading(page, title)).toBeAttached();
  }
});

test("the manifest and its icons are there", async ({ request }) => {
  const response = await request.get("/manifest.webmanifest");
  expect(response.headers()["content-type"]).toContain("manifest");
  const manifest = (await response.json()) as { icons: { src: string }[] };
  for (const { src } of manifest.icons) {
    const icon = await request.get(src);
    expect(icon.headers()["content-type"]).toBe("image/png");
  }
});

test.describe("on a phone", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

  test("the sidebar is a sheet and settings go list, then item", async ({
    page,
  }) => {
    await page.goto("/tests");
    await expect(heading(page, "Tests")).toBeAttached();
    await page.getByRole("button", { name: "Menu" }).click();
    const sheet = page.getByRole("dialog", { name: "Menu" });
    await sheet.getByRole("button", { name: "Settings" }).click();
    await expect(sheet).toBeHidden();

    await page.getByRole("button", { name: "Limits" }).click();
    await expect(page.getByLabel("Machines in total")).toBeVisible();
    await page.goBack();
    await expect(page).toHaveURL(/\/settings$/);
    await expect(page.getByRole("button", { name: "Limits" })).toBeVisible();
    await expect(page.getByLabel("Machines in total")).toHaveCount(0);

    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth,
    );
    expect(overflow).toBeLessThanOrEqual(0);
  });
});
