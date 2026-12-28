import js from "@eslint/js";
import { defineConfig, globalIgnores } from "eslint/config";
import reactHooks from "eslint-plugin-react-hooks";
import reactRefresh from "eslint-plugin-react-refresh";
import unusedImports from "eslint-plugin-unused-imports";
import globals from "globals";
import tseslint from "typescript-eslint";
import a11y from "./scripts/a11y/eslint-names.mjs";

export default defineConfig([
  globalIgnores(["dist", "coverage", "go", "e2e/.run"]),
  { linterOptions: { reportUnusedDisableDirectives: "error" } },
  {
    files: ["**/*.{js,mjs}"],
    extends: [js.configs.recommended],
    languageOptions: { globals: globals.node },
  },
  {
    // Run code inside the page they check.
    files: [
      "scripts/check-borders.mjs",
      "scripts/lib/borders-core.mjs",
      "scripts/a11y/{axe,keyboard}.mjs",
    ],
    languageOptions: { globals: { ...globals.node, ...globals.browser } },
  },
  {
    // Also run code inside the page, with a helper that they put there.
    files: ["scripts/{bench,screenshots}/*.mjs"],
    languageOptions: {
      globals: { ...globals.node, ...globals.browser, bench: "readonly" },
    },
  },
  {
    files: ["**/*.{ts,tsx}"],
    extends: [js.configs.recommended, tseslint.configs.recommended],
    plugins: { "unused-imports": unusedImports },
    rules: {
      "unused-imports/no-unused-imports": "error",
      "unused-imports/no-unused-vars": [
        "error",
        { varsIgnorePattern: "^_", argsIgnorePattern: "^_" },
      ],
      "@typescript-eslint/no-unused-vars": "off",
      "@typescript-eslint/no-explicit-any": "error",
    },
  },
  {
    files: ["src/ui/**/*.{ts,tsx}"],
    extends: [reactRefresh.configs.vite],
    plugins: { "react-hooks": reactHooks },
    languageOptions: { globals: globals.browser },
    rules: {
      "react-hooks/exhaustive-deps": "error",
      "react-hooks/rules-of-hooks": "error",
      "react-refresh/only-export-components": "error",
    },
  },
  {
    // Fields and icon buttons need a name a screen reader can say.
    files: ["src/ui/**/*.tsx"],
    ignores: ["src/ui/tests/**"],
    plugins: { a11y },
    rules: { "a11y/control-name": "error" },
  },
  {
    // The entry file starts the app and is never hot reloaded.
    files: ["src/ui/main.tsx", "src/ui/tests/**"],
    rules: { "react-refresh/only-export-components": "off" },
  },
  {
    // Fakes stand in for types that are too big to build in a test.
    files: ["**/tests/**/*.{ts,tsx}"],
    rules: { "@typescript-eslint/no-explicit-any": "off" },
  },
  {
    // Split a file by what it does before it gets this long.
    files: ["src/**/*.{ts,tsx}"],
    ignores: ["src/**/tests/**"],
    rules: { "max-lines": ["error", 1000] },
  },
]);
