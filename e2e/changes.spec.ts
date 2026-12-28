import type { Page } from "@playwright/test";
import type { ChangePage } from "../src/types/changes.ts";
import type { KeptFile } from "../src/types/tests.ts";
import { client } from "./lib/client.ts";
import { expect, test, type Stack } from "./lib/stack.ts";

/** Opens a Windows machine and installs an app on it. */
async function install(stack: Stack, name: string, file: string) {
  const api = client(stack.url);
  const { id, machines } = await api.open({
    name,
    systems: [{ system: "windows-11" }],
  });
  const machine = machines[0]!.id;
  await expect
    .poll(() => api.state(machine), { timeout: 20_000 })
    .toBe("ready");
  const { id: upload } = await api.upload(file, Buffer.from("an installer"));
  const done = await api.act(machine, "install", { file: upload });
  expect(done.state).toBe("done");
  const app = done.kind === "install" ? done.result!.apps[0]! : null;
  const lists = async () =>
    (
      await api.call<{ items: KeptFile[] }>("GET", `/tests/${id}/artifacts`)
    ).items.filter(({ kind }) => kind === "changes");
  await expect
    .poll(async () => (await lists()).map(({ moment }) => moment))
    .toEqual(["installed"]);
  const read = (list: KeptFile, query = "") =>
    api.call<ChangePage>("GET", `/artifacts/${list.id}/changes?${query}`);
  return { api, id, machine, app: app!, lists, read };
}

const showChanges = async (page: Page) => {
  await page.getByRole("tab", { name: "Changes" }).click();
  await expect(page.getByText("not a virus check")).toBeVisible();
};

test("shows what an installer changed and what it left", async ({
  stack,
  page,
}) => {
  const { api, id, machine, app, lists, read } = await install(
    stack,
    "Installs",
    "Demo.exe",
  );
  const [first] = await lists();
  const { summary } = await read(first!);
  expect(summary.sections.services).toEqual({
    added: 1,
    changed: 0,
    removed: 0,
  });

  const uninstalled = await api.act(machine, "uninstall", { app: app.id });
  expect(uninstalled.state).toBe("done");
  await expect
    .poll(async () => (await lists()).map(({ moment }) => moment))
    .toEqual(["installed", "uninstalled"]);
  await api.call("POST", `/tests/${id}/close`);
  await expect.poll(() => api.state(machine)).toBe("closed");

  await page.goto(`/tests/${id}/${machine}`);
  await showChanges(page);
  const summaryText = page.locator("[data-slot=change-summary]");
  await expect(summaryText).toContainText("Leaves 2 files");
  await expect(
    page.getByRole("button", { name: /^Files of the person/ }),
  ).toBeVisible();

  await page.getByRole("combobox", { name: "Which time" }).click();
  await page.getByRole("option", { name: /^After installing/ }).click();
  await expect(summaryText).toContainText("Adds 17 files");
  await expect(summaryText).toContainText("Opens demo:");
  const list = page.getByRole("list", { name: "What changed" });
  await expect(list.getByText("DemoUpdate")).toBeVisible();

  // The tree opens one level at a time.
  await page.getByRole("button", { name: /^Files \d/ }).click();
  await page.getByRole("button", { name: /^C:/ }).click();
  await page.getByRole("button", { name: /Program Files\\Demo/ }).click();
  await expect(list.getByText("uninstall.exe", { exact: true })).toBeVisible();

  await page.getByRole("button", { name: /^Runs with all rights/ }).click();
  await expect(list.getByRole("listitem")).toHaveCount(2);
  await page.getByRole("button", { name: /^Runs with all rights/ }).click();
  const search = page.getByRole("searchbox", { name: "Search changes" });
  await search.fill("part-7.dat");
  await expect(list.locator("[data-slot=change]")).toHaveCount(1);
  await search.fill("System.evtx");
  await expect(page.getByText("Nothing matches")).toBeVisible();
  await page.getByRole("button", { name: "Show 1 hidden change" }).click();
  await expect(list.locator("[data-slot=change]")).toHaveCount(1);

  const arrives = page.waitForEvent("download");
  await page.getByRole("button", { name: "CSV" }).click();
  expect((await arrives).suggestedFilename()).toBe("changes.csv");
});

test("a machine without an app has nothing in its list", async ({
  stack,
  page,
}) => {
  const api = client(stack.url);
  const { id, machines } = await api.open({
    name: "Idle",
    systems: [{ system: "debian-13" }],
  });
  const machine = machines[0]!.id;
  await expect
    .poll(() => api.state(machine), { timeout: 20_000 })
    .toBe("ready");
  await page.goto(`/tests/${id}/${machine}`);
  await page.getByRole("button", { name: "Machine details" }).click();
  await page.getByRole("tab", { name: "Changes" }).click();
  await page.getByRole("button", { name: "Look now" }).click();
  await expect(page.getByText("Nothing changed")).toBeVisible();
});

test("stays quick with a large app, and compares two versions", async ({
  stack,
  page,
}) => {
  const older = await install(stack, "Older", "Demo.exe");
  const newer = await install(stack, "Newer", "large.exe");
  const [list] = await newer.lists();
  const began = Date.now();
  const { count } = await newer.read(list!, "section=files");
  expect(count).toBeGreaterThan(30_000);
  expect(Date.now() - began).toBeLessThan(5000);

  await page.goto(`/tests/${newer.id}/${newer.machine}`);
  await page.getByRole("button", { name: "Machine details" }).click();
  await showChanges(page);
  await page.getByRole("searchbox", { name: "Search changes" }).fill("part-");
  // A page of them, the heading and the button for more.
  await expect(
    page
      .getByRole("list", { name: "What changed" })
      .getByRole("listitem")
      .first(),
  ).toHaveAttribute("aria-setsize", "202");

  await page.goto(`/results/${older.id}/${newer.id}`);
  const diff = page.locator("[data-slot=changes-diff]");
  await expect(diff.getByText(/^Only Newer does this/)).toBeVisible();
  await expect(diff.getByText(/^No longer done, only in Older/)).toBeVisible();
});
