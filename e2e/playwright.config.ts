import { defineConfig, devices } from "@playwright/test";

/** Every test starts its own server and fake host, see lib/stack.ts. */
export default defineConfig({
  testDir: ".",
  outputDir: ".run/results",
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI
    ? [["github"], ["html", { open: "never", outputFolder: ".run/report" }]]
    : "list",
  use: {
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
});
