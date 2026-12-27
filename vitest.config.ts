import { defineConfig, mergeConfig } from "vitest/config";
import viteConfig from "./vite.config.ts";

export default mergeConfig(
  viteConfig,
  defineConfig({
    test: {
      coverage: {
        provider: "v8",
        reporter: ["text", "html"],
        include: ["src/**/*.{ts,tsx}"],
        exclude: ["src/**/tests/**"],
      },
      projects: [
        {
          extends: true,
          test: {
            name: "backend",
            environment: "node",
            include: ["src/backend/tests/**/*.test.ts"],
          },
        },
        {
          extends: true,
          test: {
            name: "ui",
            environment: "jsdom",
            include: ["src/ui/tests/**/*.test.{ts,tsx}"],
            setupFiles: ["./src/ui/tests/setup.ts"],
          },
        },
        {
          extends: true,
          test: {
            name: "scripts",
            environment: "node",
            include: ["scripts/**/*.test.ts"],
          },
        },
      ],
    },
  }),
);
