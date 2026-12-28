import { describe, expect, it } from "vitest";
import {
  archOfName,
  fitsPattern,
  infoFromName,
  kindOfName,
  patternOfName,
} from "../../apps/classify.ts";
import { match, type Candidate } from "../../apps/match.ts";
import releases from "./fixtures/releases.json" with { type: "json" };

const systems = [
  "windows-11",
  "debian-13",
  "ubuntu-26.04",
  "fedora-45",
  "android-16-phone",
];

const candidates = (names: string[]): Candidate[] =>
  names.map((name) => ({ id: name, name, info: infoFromName(name) }));

const picks = (
  names: string[],
  wanted = systems,
  rules: Record<string, string> = {},
  chosen: Record<string, string> = {},
) => match(candidates(names), wanted, { appName: "app", rules, chosen });

describe("choosing from real releases", () => {
  it("has at least 25 projects", () => {
    expect(
      new Set(releases.map(({ repo }) => repo)).size,
    ).toBeGreaterThanOrEqual(25);
  });

  it.each(releases)("$repo $tag", ({ repo, assets, expect: wanted }) => {
    const found = match(candidates(assets), systems, {
      appName: repo.split("/")[1] ?? "",
      rules: {},
    });
    const byFamily = Object.fromEntries(
      found.map(({ system, file }) => [system.split("-")[0], file]),
    );
    expect(byFamily).toEqual(wanted);
    for (const { why } of found) expect(why).not.toBe("");
  });
});

describe("what is never chosen", () => {
  const junk = [
    "app-1.0.0-x86_64.deb.sha256",
    "app-1.0.0-setup.exe.sig",
    "app-1.0.0-setup.exe.blockmap",
    "latest-linux.yml",
    "SHA256SUMS",
    "app_1.0.0_amd64.deb.asc",
    "app-dbgsym_1.0.0_amd64.deb",
    "app-1.0.0-src.tar.gz",
    "app-1.0.0-Windows-x64-PDBs.zip",
    "app-1.0.0.nupkg",
    "app-1.0.0-arm64.dmg",
    "app-1.0.0-mac-x64.zip",
    "app-1.0.0-aarch64.rpm",
    "app-1.0.0-linux-armv7.tar.gz",
    "app-1.0.0-freebsd-amd64.tar.gz",
    "app-1.0.0-linux-riscv64.tar.gz",
  ];

  it("skips checksums, signatures, sources and other processors", () => {
    for (const { file } of picks(junk)) expect(file).toBeNull();
  });

  it("says when only the processor is wrong", () => {
    const [deb] = picks(["app_1.0.0_arm64.deb"], ["debian-13"]);
    expect(deb).toMatchObject({
      file: null,
      why: "No file here works on Debian. What fits is built for another processor",
    });
  });
});

describe("phones", () => {
  const phone = (...names: string[]) => picks(names, ["android-17-phone"])[0];

  it("takes an app for 64 bit ARM when there is nothing better", () => {
    expect(phone("app-arm64-v8a.apk", "app-armeabi-v7a.apk")).toMatchObject({
      file: "app-arm64-v8a.apk",
      why: "An Android package for ARM, which our phones translate, the only file that works on Android",
    });
    expect(phone("app-arm64-v8a.apk", "app-x86_64.apk")?.file).toBe(
      "app-x86_64.apk",
    );
  });

  it("takes nothing for 32 bit ARM", () => {
    expect(phone("app-armeabi-v7a.apk")?.file).toBeNull();
  });
});

describe("rules and choices", () => {
  const files = [
    "app-1.0.0-setup.exe",
    "app-1.0.0-portable.exe",
    "app-1.0.0.msi",
  ];

  it("keeps a choice for this build", () => {
    const [pick] = picks(
      files,
      ["windows-11"],
      {},
      {
        "windows-11": "app-1.0.0.msi",
      },
    );
    expect(pick).toMatchObject({
      file: "app-1.0.0.msi",
      chosen: true,
      why: "You picked this file",
    });
  });

  it("finds the same file in a later version with a rule", () => {
    const rule = patternOfName("app-1.0.0-portable.exe", "v1.0.0");
    const next = ["app-2.3.10-setup.exe", "app-2.3.10-portable.exe"];
    const [pick] = picks(next, ["windows-11"], { "windows-11": rule });
    expect(pick).toMatchObject({
      file: "app-2.3.10-portable.exe",
      chosen: false,
      why: "It matches the file you picked for an earlier build",
    });
  });

  it("falls back when no file fits the rule any more", () => {
    const [pick] = picks(files, ["windows-11"], { "windows-11": "gone-*" });
    expect(pick?.file).toBe("app-1.0.0-setup.exe");
  });

  it("swaps version numbers for stars and keeps processors", () => {
    const pattern = patternOfName("App_2.6.0_amd64.deb");
    expect(pattern).toBe("app_*_amd64.deb");
    expect(fitsPattern("app_3.0.1_amd64.deb", pattern)).toBe(true);
    expect(fitsPattern("app_3.0.1_arm64.deb", pattern)).toBe(false);
    expect(patternOfName("tool-x86_64-fc45.rpm")).toBe("tool-x86_64-fc45.rpm");
  });
});

describe("names", () => {
  it.each([
    ["app-win32-x64.zip", "zip", "x86_64"],
    ["App Setup 1.0.exe", "exe", null],
    ["app_i386.deb", "deb", "x86"],
    ["app-armeabi-v7a.apk", "apk", "arm"],
    ["app-universal-release.apk", "apk", "universal"],
    ["tool_linux_amd64", "binary", "x86_64"],
    ["notes.md", "other", null],
  ])("%s is %s for %s", (name, kind, arch) => {
    expect(kindOfName(name)).toBe(kind);
    expect(archOfName(name)).toBe(arch);
  });
});
