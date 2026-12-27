#!/usr/bin/env node
// Accessibility checks: axe-core on the app (a throwaway server with the fake
// host) and on the gallery, then Tab through the gallery.
//
//   npm run build && npm run build:go && npm run test:a11y
//     [-- --part app,gallery,keyboard] [--looks dark,light,high-contrast-dark]
//     [--sizes 1440x900,390x844] [--jobs 3] [--out <dir>]
//
// Fails on any serious or critical finding that exceptions.json does not
// explain, and on a Tab stop that is hidden or shows no focus.

import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { chromium } from "@playwright/test";
import { createServer } from "vite";
import { startServer } from "../../src/backend/server.ts";
import { runAxe } from "./axe.mjs";
import { explain } from "./findings.mjs";
import { walkFocus } from "./keyboard.mjs";

const here = import.meta.dirname;
const root = path.resolve(here, "../..");
const arg = (name, fallback) => {
  const at = process.argv.indexOf(name);
  return at < 0 ? fallback : process.argv[at + 1];
};
const list = (name, fallback) => arg(name, fallback).split(",");
const PARTS = list("--part", "app,gallery,keyboard");
const LOOKS = list("--looks", "dark,light,high-contrast-dark");
const SIZES = list("--sizes", "1440x900,390x844");
const JOBS = Number(arg("--jobs", "3"));
const OUT = path.resolve(
  arg("--out") ?? fs.mkdtempSync(path.join(os.tmpdir(), "freshboot-a11y-")),
);
const exceptions = JSON.parse(
  fs.readFileSync(path.join(here, "exceptions.json"), "utf8"),
);

const GALLERY_OPENS = [
  "",
  "menu",
  "dialog",
  "confirm",
  "select",
  "tooltip",
  "toast",
  "side",
  "edit",
];

const screenOptions = (size) => {
  const [width, height] = size.split("x").map(Number);
  const phone = width < 768;
  return { viewport: { width, height }, hasTouch: phone, isMobile: phone };
};

async function pool(jobs, work) {
  const waiting = [...jobs];
  await Promise.all(
    Array.from({ length: JOBS }, async () => {
      while (waiting.length) await work(waiting.shift());
    }),
  );
}

/** The real server with a fake host, serving the built UI. */
async function startApp() {
  const dataDir = fs.mkdtempSync(
    path.join(os.tmpdir(), "freshboot-a11y-data-"),
  );
  const server = await startServer({
    port: 0,
    bind: "127.0.0.1",
    dataDir,
    trustProxy: [],
    dev: true,
  });
  const url = `http://127.0.0.1:${server.port}`;
  const connected = once(server.services.hosts.news, "settled");
  const host = spawn(
    path.join(root, "go/bin/freshboot-host"),
    [
      "--fake",
      `--server=${url}`,
      `--token-file=${path.join(dataDir, "keys/host-token")}`,
    ],
    { stdio: "ignore" },
  );
  const ended = once(host, "exit");
  const stop = async () => {
    host.kill();
    await ended;
    await server.close();
    fs.rmSync(dataDir, { recursive: true });
  };
  await Promise.race([
    connected,
    ended.then(() => {
      throw new Error("the fake host stopped, run npm run build:go first");
    }),
  ]);
  return { url, stop };
}

/** One page in one look and size. `look` is the color scheme for the app. */
async function openView(browser, view) {
  const context = await browser.newContext({
    ...screenOptions(view.size),
    colorScheme: view.scheme,
  });
  const page = await context.newPage();
  await page.goto(view.url);
  await page.waitForSelector(view.ready);
  await page.waitForTimeout(500);
  return { context, page };
}

async function checkViews(browser, views) {
  const results = [];
  await pool(views, async (view) => {
    const result = { ...view, findings: [] };
    results.push(result);
    let context;
    try {
      const opened = await openView(browser, view);
      context = opened.context;
      result.findings = await runAxe(opened.page);
      await opened.page.screenshot({
        path: path.join(OUT, `${view.screen}-${view.look}-${view.size}.png`),
      });
    } catch (error) {
      result.failed = String(error.message).split("\n")[0];
    }
    await context?.close();
  });
  return results;
}

function appViews(app) {
  return ["dark", "light"].flatMap((look) =>
    SIZES.map((size) => ({
      screen: "hosts",
      look,
      scheme: look,
      size,
      url: app.url,
      ready: "main li",
    })),
  );
}

function galleryViews(base) {
  const view = (look, size, open, state) => ({
    screen: `gallery-${open || state}`,
    look,
    size,
    url: `${base}/?gallery&${new URLSearchParams({ look, state, ...(open && { open }) })}`,
    ready: "[data-gallery-root]",
  });
  return LOOKS.flatMap((look) =>
    SIZES.flatMap((size) => [
      ...GALLERY_OPENS.map((open) => view(look, size, open, "full")),
      ...["empty", "loading", "error"].map((state) =>
        view(look, size, "", state),
      ),
    ]),
  );
}

async function keyboardPart(browser, views) {
  let ok = true;
  for (const view of views) {
    const { context, page } = await openView(browser, view);
    const { stops, faults } = await walkFocus(page);
    console.log(
      `${faults.length ? "FAIL" : "ok  "}  keyboard: ${view.screen}, ${stops} stops`,
    );
    for (const fault of faults) console.log(`      ${fault}`);
    if (faults.length) ok = false;
    await context.close();
  }
  return ok;
}

async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  const stops = [];
  const results = [];
  let ok = true;
  try {
    const app = await startApp();
    stops.push(app.stop);
    // The gallery is only in the dev server.
    const vite = await createServer({
      root,
      logLevel: "error",
      server: { port: 5199, strictPort: false, host: "127.0.0.1" },
    });
    await vite.listen();
    stops.push(() => vite.close());
    const gallery = `http://127.0.0.1:${vite.httpServer.address().port}`;
    const browser = await chromium.launch();
    stops.push(() => browser.close());
    if (PARTS.includes("app"))
      results.push(...(await checkViews(browser, appViews(app))));
    if (PARTS.includes("gallery"))
      results.push(...(await checkViews(browser, galleryViews(gallery))));
    if (PARTS.includes("keyboard"))
      ok = await keyboardPart(browser, [
        {
          ...galleryViews(gallery).find((v) => v.screen === "gallery-full"),
          size: "1440x900",
        },
      ]);
  } finally {
    for (const stop of stops.reverse()) await stop();
  }
  fs.writeFileSync(
    path.join(OUT, "a11y.json"),
    JSON.stringify(results, null, 2),
  );
  const { lines, bad } = explain(results, exceptions);
  console.log(lines.join("\n"));
  console.log(`${results.length} views checked, ${bad} problems. ${OUT}`);
  if (bad || !ok) process.exitCode = 1;
}

main().catch((error) => {
  console.error(error);
  process.exit(2);
});
