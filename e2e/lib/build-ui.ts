import path from "node:path";
import { build } from "vite";

/** Builds the UI with the gallery, so tests run under the real page policy. */
export default async function buildUi() {
  const root = path.resolve(import.meta.dirname, "../..");
  await build({
    root,
    mode: "gallery",
    logLevel: "warn",
    build: { outDir: path.join(root, "e2e/.run/ui") },
  });
}
