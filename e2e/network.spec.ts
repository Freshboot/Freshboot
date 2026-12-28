import type { Page } from "@playwright/test";
import type { Test } from "../src/types/tests.ts";
import { client } from "./lib/client.ts";
import { expect, test, type Stack } from "./lib/stack.ts";

async function webApp(stack: Stack) {
  const api = client(stack.url);
  return api.call<{ id: string }>("POST", "/builds", {
    link: "https://app.example",
    as: "web",
  });
}

/** A test whose machines have opened the app, so they made connections. */
async function openApp(stack: Stack, systems: string[]) {
  const api = client(stack.url);
  const build = await webApp(stack);
  const made = await api.open({
    name: "Network",
    build: build.id,
    systems: systems.map((system) => ({ system })),
  });
  const machines = made.machines.map((machine) => machine.id);
  for (const machine of machines) {
    await expect
      .poll(() => api.state(machine), { timeout: 20_000 })
      .toBe("opened");
  }
  return { api, id: made.id, machine: machines[0]!, machines };
}

async function showNetwork(page: Page, test: string, machine: string) {
  await page.goto(`/tests/${test}/${machine}`);
  await page.getByRole("button", { name: "Machine details" }).click();
  await page.getByRole("tab", { name: "Network" }).click();
}

const site = (page: Page, name: string) =>
  page.locator("[data-slot=site]").filter({ hasText: name });

const choose = async (page: Page, button: string, choice: string) => {
  await page.getByRole("button", { name: button }).first().click();
  await page.getByRole("menuitemradio", { name: choice }).click();
};

test("shows the sites and changes the connection while it runs", async ({
  stack,
  page,
}) => {
  const { api, id, machine, machines } = await openApp(stack, [
    "debian-13",
    "windows-11",
  ]);
  await showNetwork(page, id, machine);
  await expect(site(page, "example.com").first()).toBeVisible();
  await expect(site(page, "192.168.1.1")).toContainText("Blocked");
  await expect(site(page, "updates.fake.example")).toBeHidden();
  await page.getByRole("button", { name: /the system contacts by/ }).click();
  await expect(site(page, "updates.fake.example")).toBeVisible();
  await page.getByRole("tab", { name: "All", exact: true }).click();
  await expect(page.locator("[data-slot=connection]")).toHaveCount(3);

  await choose(page, "Network of this machine", "Slow 3G");
  const mark = page.locator("[data-slot=network-mark]");
  await expect(mark.first()).toContainText("Slow 3G");
  await expect
    .poll(async () => (await api.machine(machine)).network.conditions)
    .toMatchObject({ delayMs: 400 });

  await page.getByRole("button", { name: "Network of this machine" }).click();
  await page.getByRole("menuitem", { name: "Own values..." }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Delay in ms, there and back").fill("200");
  await dialog.getByLabel("Packets lost in %").fill("3");
  await dialog.getByRole("button", { name: "Apply" }).click();
  await expect(dialog).toBeHidden();
  await expect
    .poll(async () => (await api.machine(machine)).network.conditions)
    .toMatchObject({ delayMs: 200, lossPercent: 3 });
  await page.getByRole("tab", { name: "Activity" }).click();
  await expect(page.getByText("changed to slow 3G")).toBeVisible();
  await expect(page.getByText("200 ms delay, 3% loss")).toBeVisible();

  // The whole test in one click, and every card on the wall says so.
  await page.goto(`/tests/${id}`);
  await choose(page, "Network of every machine", "Offline");
  await expect(mark).toHaveCount(2);
  await expect(mark.first()).toContainText("Offline");
  await choose(page, "Network of every machine", "Normal");
  await expect(mark).toHaveCount(0);

  // The list stays after the machines are closed.
  await api.call("POST", `/tests/${id}/close`);
  await expect
    .poll(async () => (await api.call<Test>("GET", `/tests/${id}`)).state)
    .toBe("finished");
  await showNetwork(page, id, machines[1]!);
  await expect(site(page, "192.168.1.1")).toContainText("Blocked");
  await expect(
    page.getByRole("button", { name: "Network of this machine" }),
  ).toHaveCount(0);
});

test("10,000 connections scroll with only a few rows drawn", async ({
  stack,
  page,
}) => {
  const { api, id, machine } = await openApp(stack, ["debian-13"]);
  await api.act(machine, "command", { command: "connect 10000" });
  await expect
    .poll(
      async () =>
        (
          await api.call<{ sites: object[] }>(
            "GET",
            `/machines/${machine}/sites`,
          )
        ).sites.length,
      { timeout: 30_000 },
    )
    .toBe(10_003);

  await showNetwork(page, id, machine);
  await page.getByRole("tab", { name: "All", exact: true }).click();
  const rows = page.locator("[data-slot=connection]");
  const list = page.getByRole("list", { name: "Network" });
  await expect(list.getByRole("listitem").first()).toHaveAttribute(
    "aria-setsize",
    "10003",
    { timeout: 20_000 },
  );
  expect(await rows.count()).toBeLessThan(60);

  // The newest first.
  await expect(rows.filter({ hasText: "site-9999.example.com" })).toBeVisible();

  // Down the whole list in big steps, and how long a frame took.
  const frames = await list.evaluate(async (element) => {
    const scroller = element.parentElement!;
    const times: number[] = [];
    let before = performance.now();
    for (let step = 0; step <= 200; step++) {
      scroller.scrollTop = (scroller.scrollHeight * step) / 200;
      await new Promise(requestAnimationFrame);
      const now = performance.now();
      times.push(now - before);
      before = now;
    }
    times.sort((a, b) => a - b);
    return { middle: times[100]!, slow: times[190]! };
  });
  test.info().annotations.push({
    type: "frames",
    description: JSON.stringify(frames),
  });
  console.log("frames in ms", frames);
  expect(frames.middle).toBeLessThan(50);
  // The height is an estimate until a row was seen, so the end can still move.
  await expect
    .poll(async () => {
      await list.evaluate((element) => {
        element.parentElement!.scrollTop = element.parentElement!.scrollHeight;
      });
      return rows.filter({ hasText: "site-0.example.com" }).count();
    })
    .toBe(1);
  expect(await rows.count()).toBeLessThan(60);
});

test("starts a test without any network", async ({ stack, page }) => {
  const api = client(stack.url);
  const build = await webApp(stack);
  await page.goto(`/tests/new?build=${build.id}`);
  await page.getByText("Options", { exact: true }).click();
  await page.getByRole("combobox", { name: "Network" }).click();
  await page.getByRole("option", { name: "No network" }).click();
  await expect(page.getByRole("combobox", { name: "Connection" })).toBeHidden();
  await page.getByRole("button", { name: /^Open/ }).click();
  await expect(page).toHaveURL(/\/tests\/t[\w-]+/);
  await expect(page.locator("[data-slot=network-mark]").first()).toContainText(
    "No network",
  );
  const { items } = await api.call<{ items: Test[] }>("GET", "/tests");
  expect(items[0]?.machines[0]?.network.mode).toBe("off");
});
