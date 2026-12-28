import fs from "node:fs";
import path from "node:path";
import { describe, expect, test } from "vitest";
import { detect } from "../../../apps/read/detect.ts";
import { readFile } from "../../../apps/read/index.ts";
import { bufferSource } from "../../../apps/read/source.ts";

const files = path.join(import.meta.dirname, "../fixtures/files");
const read = (name: string, as = name) => readFile(path.join(files, name), as);

const hello = { name: "Hello Tool", version: "1.2.3" };

// Real packages, see scripts/make-app-fixtures.sh.
const cases: [string, Record<string, unknown>, boolean][] = [
  [
    "hello.deb",
    {
      ...hello,
      kind: "deb",
      os: "linux",
      arch: "x86_64",
      identifier: "hello-tool",
      minOs: "glibc 2.34",
    },
    true,
  ],
  [
    "hello.rpm",
    {
      ...hello,
      kind: "rpm",
      os: "linux",
      arch: "x86_64",
      version: "1.2.3-1",
      identifier: "hello-tool",
      minOs: "glibc 2.34",
    },
    true,
  ],
  ["hello.msi", { ...hello, kind: "msi", os: "windows", arch: "x86_64" }, true],
  [
    "hello.msix",
    {
      kind: "msix",
      os: "windows",
      arch: "x86_64",
      name: "Hello Tool",
      identifier: "Example.HelloTool",
      version: "1.2.3.0",
      minOs: "Windows 10.0.17763.0",
    },
    true,
  ],
  ["hello.snap", { ...hello, kind: "snap", os: "linux", arch: "x86_64" }, true],
  [
    "hello.AppImage",
    { ...hello, kind: "appimage", os: "linux", arch: "x86_64" },
    true,
  ],
  [
    "hello.flatpak",
    {
      kind: "flatpak",
      os: "linux",
      arch: "x86_64",
      identifier: "com.example.Hello",
      name: "Hello",
    },
    false,
  ],
  [
    "hello-setup.exe",
    { ...hello, kind: "exe", installer: "nsis", os: "windows" },
    false,
  ],
  [
    "hello.apk",
    {
      ...hello,
      kind: "apk",
      os: "android",
      arch: "x86_64",
      identifier: "com.example.hello",
      minOs: "Android 7.0",
    },
    true,
  ],
  [
    "hello.xapk",
    {
      ...hello,
      kind: "xapk",
      os: "android",
      arch: "x86_64",
      identifier: "com.example.hello",
      minOs: "Android 7.0",
    },
    true,
  ],
  ["hello-linux.tar.gz", { kind: "tar", os: "linux", arch: "x86_64" }, false],
  ["hello-linux.zip", { kind: "zip", os: "linux", arch: "x86_64" }, false],
];

describe("reading packages", () => {
  test.each(cases)("%s", async (file, expected, icon) => {
    const { found, failed } = await read(file);
    expect(failed).toBeNull();
    expect(found).toMatchObject(expected);
    if (icon) expect(found?.icon?.type).toMatch(/^image\//);
  });

  test("goes by the content, not the name", async () => {
    const { found } = await read("hello.deb", "setup.exe");
    expect(found?.kind).toBe("deb");
  });

  test("knows a snap it can't unpack", async () => {
    const data = fs.readFileSync(path.join(files, "hello.snap"));
    data.writeUInt16LE(3, 20); // LZO
    expect(await detect(bufferSource(data), "hello.snap")).toMatchObject({
      kind: "snap",
      os: "linux",
      name: null,
    });
    expect((await detect(bufferSource(data), "hello.exe")).kind).toBe("other");
  });

  test("says what it does not know", async () => {
    const { found, failed } = await readFile(import.meta.filename, "app.exe");
    expect(failed).toBeNull();
    expect(found).toMatchObject({ kind: "other", os: null, name: null });
  });

  test("gives up after the time limit", async () => {
    const result = await readFile(path.join(files, "hello.deb"), "a.deb", 1);
    expect(result).toEqual({ found: null, failed: "slow" });
  });
});
