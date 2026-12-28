import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { version } from "../../config.ts";
import { testServer } from "../lib/server.ts";

it("offers the command line tool to anyone, with its version", async () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "freshboot-tool-"));
  onTestFinished(() => fs.rmSync(folder, { recursive: true, force: true }));
  fs.writeFileSync(path.join(folder, "freshboot-windows-amd64.exe"), "a tool");
  fs.writeFileSync(path.join(folder, "freshboot-host-linux-amd64"), "no");
  const { ask, url } = await testServer({ dev: false, downloads: folder });

  const list = await ask("GET /downloads");
  expect(list.headers.get("x-freshboot-version")).toBe(version);
  expect(list.body).toEqual({
    items: [
      {
        id: "freshboot-windows-amd64.exe",
        os: "windows",
        arch: "amd64",
        size: 6,
        sha256: createHash("sha256").update("a tool").digest("hex"),
      },
    ],
    next: null,
  });

  const file = await fetch(`${url}/downloads/freshboot-windows-amd64.exe`);
  expect(await file.text()).toBe("a tool");
  expect(file.headers.get("content-disposition")).toContain("freshboot.exe");
  for (const name of ["freshboot-host-linux-amd64", "..%2Fpackage.json"]) {
    expect((await fetch(`${url}/downloads/${name}`)).status).toBe(404);
  }
});
