import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { Page } from "@playwright/test";
import type { KeptFile, Test } from "../src/types/tests.ts";
import { client } from "./lib/client.ts";
import { expect, test, type Stack } from "./lib/stack.ts";

/** Markup and control characters, the way a hostile machine might log them. */
const HOSTILE =
  "echo <img src=x onerror=alert(1)><script>alert(2)</script> \u001b[31m\u202eevil\u0007";

async function open(stack: Stack, name: string) {
  const api = client(stack.url);
  const { id, machines } = await api.open({
    name,
    systems: [{ system: "debian-13" }],
  });
  const machine = machines[0]!.id;
  await expect
    .poll(() => api.state(machine), { timeout: 20_000 })
    .toBe("ready");
  const files = async () =>
    (await api.call<{ items: KeptFile[] }>("GET", `/tests/${id}/artifacts`))
      .items;
  const recording = async () =>
    (await files()).find((file) => file.kind === "recording");
  return { api, id, machine, files, recording };
}

/** Reads a kept file the way the player does, in parts. */
async function start(stack: Stack, id: string) {
  const response = await fetch(`${stack.url}/api/v1/artifacts/${id}`, {
    headers: { Range: "bytes=0-11" },
  });
  expect(response.status).toBe(206);
  expect(response.headers.get("content-security-policy")).toContain("sandbox");
  return Buffer.from(await response.arrayBuffer()).toString("latin1", 4, 8);
}

const closed = (page: Page) =>
  expect(page.getByText("All machines of this test are closed")).toBeVisible();

test("keeps everything after the machines are closed", async ({
  stack,
  page,
}, info) => {
  const { api, id, machine, files } = await open(stack, "Kept");
  await api.act(machine, "screenshot");
  await api.act(machine, "command", { command: HOSTILE });
  // Long enough for the recording to have some pictures.
  await page.waitForTimeout(2000);
  await api.call("POST", `/tests/${id}/close`);

  await expect
    .poll(
      async () =>
        (await files())
          .map((file) => `${file.kind} ${file.moment ?? ""} ${file.state}`)
          .sort(),
      { timeout: 20_000 },
    )
    .toEqual([
      "log  complete",
      "recording  complete",
      "screenshot  complete",
      "screenshot closing complete",
    ]);

  const kept = (await files()).find((file) => file.kind === "recording")!;
  expect(await start(stack, kept.id)).toBe("ftyp");

  await page.goto(`/tests/${id}`);
  await closed(page);
  await expect(
    page.getByRole("img", { name: /^The last picture of/ }),
  ).toBeVisible();
  await page.getByRole("tab", { name: "Screenshots" }).click();
  await expect(
    page.getByRole("heading", { name: "Before closing" }),
  ).toBeVisible();

  await page.goto(`/tests/${id}/${machine}`);
  await expect(page.getByText("This machine is closed").first()).toBeVisible();
  await expect(page.locator("video")).toHaveAttribute(
    "src",
    `/api/v1/artifacts/${kept.id}`,
  );
  // The browser read it through the rules of the page.
  await expect
    .poll(() =>
      page.locator("video").evaluate((video: HTMLVideoElement) => ({
        width: video.videoWidth > 0,
        length: video.duration > 0,
      })),
    )
    .toEqual({ width: true, length: true });
  await page.getByRole("tab", { name: "Logs" }).click();
  const log = page.getByRole("log");
  await expect(log).toContainText("<script>alert(2)</script>");
  await expect(log).toContainText("␛[31m[U+202E]evil␇");
  await expect(log.locator("img, script")).toHaveCount(0);

  // The zip opens from a folder, with no server.
  const zip = info.outputPath("results.zip");
  const response = await fetch(`${stack.url}/api/v1/tests/${id}/download`);
  fs.writeFileSync(zip, Buffer.from(await response.arrayBuffer()));
  const folder = info.outputPath("unzipped");
  execFileSync("unzip", ["-q", zip, "-d", folder]);
  const problems: string[] = [];
  page.on("pageerror", (error) => problems.push(error.message));
  page.on("dialog", (dialog) => problems.push(dialog.message()));
  await page.goto(pathToFileURL(path.join(folder, "report.html")).href);
  await expect(page.getByRole("heading", { name: "Kept" })).toBeVisible();
  await expect(page.locator("body")).toContainText("Right before closing");
  await expect(page.locator("script")).toHaveCount(0);
  const broken = await page
    .locator("img")
    .evaluateAll((all) =>
      (all as HTMLImageElement[]).filter((img) => !img.naturalWidth),
    );
  expect(broken).toEqual([]);
  expect(problems).toEqual([]);

  // Deleting takes the files away.
  await api.call("DELETE", `/tests/${id}`);
  const gone = await fetch(`${stack.url}/api/v1/artifacts/${kept.id}`);
  expect(gone.status).toBe(404);
});

test("a host killed in the middle leaves a recording that plays", async ({
  stack,
  page,
}, info) => {
  const { id, machine, recording } = await open(stack, "Crash");
  await expect.poll(async () => (await recording())?.state).toBe("recording");
  // The recording is written a piece a second.
  await page.waitForTimeout(3500);
  await stack.stopHost("SIGKILL");
  await stack.startHost();
  await expect
    .poll(async () => (await recording())?.state, { timeout: 20_000 })
    .toBe("incomplete");

  const kept = (await recording())!;
  const file = info.outputPath("screen.mp4");
  const response = await fetch(`${stack.url}/api/v1/artifacts/${kept.id}`);
  fs.writeFileSync(file, Buffer.from(await response.arrayBuffer()));
  const seconds = execFileSync("ffprobe", [
    ...["-v", "error", "-show_entries", "format=duration"],
    ...["-of", "csv=p=0", file],
  ]);
  expect(Number(seconds.toString())).toBeGreaterThan(1);
  // And every picture of it decodes.
  execFileSync("ffmpeg", [
    "-v",
    "error",
    "-xerror",
    "-i",
    file,
    "-f",
    "null",
    "-",
  ]);

  await page.goto(`/tests/${id}/${machine}`);
  await expect(
    page.getByText("Recording incomplete. The end is missing"),
  ).toBeVisible();
});

test("a person marks, notes, searches and compares results", async ({
  stack,
  page,
}) => {
  const api = client(stack.url);
  const app = await api.call<{ id: string }>("POST", "/builds", {
    link: "https://app.example",
    as: "web",
  });
  const run = async (name: string) => {
    const made = await api.open({
      name,
      build: app.id,
      systems: [{ system: "debian-13" }],
    });
    const machine = made.machines[0]!.id;
    await expect
      .poll(() => api.state(machine), { timeout: 20_000 })
      .toBe("opened");
    await api.call("POST", `/tests/${made.id}/close`);
    await expect
      .poll(async () => {
        const found = await api.call<Test>("GET", `/tests/${made.id}`);
        return found.state;
      })
      .toBe("finished");
    return { id: made.id, machine };
  };
  const first = await run("First try");
  await run("Second try");

  await page.goto(`/tests/${first.id}/${first.machine}`);
  await page.getByRole("button", { name: /^Set mark of/ }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Mark", { exact: true }).click();
  await page.getByRole("option", { name: "Problem" }).click();
  await dialog.getByLabel("Comment").fill("The window stayed white");
  await dialog.getByRole("button", { name: "Save" }).click();
  await expect(dialog).toBeHidden();
  await page.getByRole("button", { name: "Machine details" }).click();
  await page.getByRole("tab", { name: "Notes" }).click();
  await page.getByLabel("Write a note").fill("Only on the first try");
  await page.getByRole("button", { name: "Add note" }).click();
  await expect(
    page.getByRole("listitem").filter({ hasText: "Only on" }),
  ).toBeVisible();

  await page.goto("/results");
  const table = page.getByRole("table", { name: "Results" });
  await expect(table.getByText("Second try")).toBeVisible();
  await page.getByLabel("Search tests and apps").fill("first");
  await expect(table.getByText("Second try")).toBeHidden();
  await page.getByLabel("Search tests and apps").fill("");
  await expect(table.getByText("Second try")).toBeVisible();
  await page.getByRole("checkbox", { name: "Select all" }).click();
  await page.getByRole("button", { name: "Compare" }).click();
  await expect(page).toHaveURL(/\/results\/[\w-]+\/[\w-]+$/);
  await expect(page.getByText("The window stayed white")).toBeVisible();
});
