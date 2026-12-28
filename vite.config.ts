import path from "node:path";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const api = process.env.FRESHBOOT_DEV_API ?? "http://127.0.0.1:8401";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: [
      {
        find: "@/types",
        replacement: path.resolve(import.meta.dirname, "src/types"),
      },
      { find: "@", replacement: path.resolve(import.meta.dirname, "src/ui") },
    ],
  },
  build: {
    outDir: "dist/ui",
    emptyOutDir: true,
    // The licenses of what ends up in the page, served with it.
    license: { fileName: "licenses.md" },
    // The content security policy blocks a font put into the CSS as data.
    assetsInlineLimit: (file) => (file.endsWith(".woff2") ? false : undefined),
  },
  server: {
    port: 5190,
    strictPort: true,
    proxy: {
      "/api": api,
      "/downloads/": api,
      "/ws": { target: api, ws: true },
    },
  },
});
