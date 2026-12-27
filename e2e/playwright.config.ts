import { defineConfig, devices } from "@playwright/test";

/** Every test starts its own server and fake host, see lib/stack.ts. */
export default defineConfig({
  testDir: ".",
  globalSetup: "./lib/build-ui.ts",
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
  projects: [
    { name: "chromium", use: { ...devices["Desktop Chrome"] } },
    // Only what is different in each browser runs in all of them.
    {
      name: "firefox",
      testMatch: "screen.spec.ts",
      use: { ...devices["Desktop Firefox"] },
    },
    {
      name: "webkit",
      testMatch: "screen.spec.ts",
      use: { ...devices["Desktop Safari"] },
    },
  ],
});
