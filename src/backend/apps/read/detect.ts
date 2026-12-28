/**
 * What a file is, told by its content. The name is only asked where two kinds
 * are the same inside.
 */
import type { Arch } from "../../../types/apps.ts";
import { readAab, readApk, readApkBundle } from "./android.ts";
import {
  archCalled,
  desktopEntry,
  elfArch,
  readDeb,
  readRpm,
} from "./linux.ts";
import { readMsi } from "./msi.ts";
import { readPe } from "./pe.ts";
import {
  BadFile,
  clean,
  found,
  head,
  iconOf,
  MAX_ICON,
  slice,
  type Found,
  type Source,
} from "./source.ts";
import { openSquashfs } from "./squashfs.ts";
import { Bytes, packingOf, readTar, unpack } from "./stream.ts";
import { openZip, type Zip } from "./zip.ts";

type First = (found: Found) => void;

const macho = [0xfeedface, 0xfeedfacf, 0xcefaedfe, 0xcffaedfe, 0xcafebabe];

/** The processor of a Windows program, from the start of it. */
function peArch(start: Buffer): Arch | null {
  if (start.length < 64 || start.readUInt16LE(0) !== 0x5a4d) return null;
  const at = start.readUInt32LE(60);
  if (at + 6 > start.length || start.readUInt32LE(at) !== 0x4550) return null;
  const machine = start.readUInt16LE(at + 4);
  if (machine === 0x8664) return "x86_64";
  if (machine === 0x14c) return "x86";
  return machine === 0xaa64 ? "arm64" : "other";
}

/** What the files of a plain archive are made for. */
class Contents {
  private readonly windows: Arch[] = [];
  private readonly linux: Arch[] = [];
  private mac = false;
  private looked = 0;

  wants(name: string): boolean {
    if (/\.app\/Contents\//.test(name)) this.mac = true;
    const file = name.slice(name.lastIndexOf("/") + 1);
    const program = /\.exe$/i.test(file) || !/\.[a-z0-9]{1,5}$/i.test(file);
    return program && this.looked < 40;
  }

  see(start: Buffer) {
    this.looked++;
    const windows = peArch(start);
    if (windows) this.windows.push(windows);
    const linux = elfArch(start);
    if (linux) this.linux.push(linux);
    if (start.length >= 4 && macho.includes(start.readUInt32BE(0))) {
      this.mac = true;
    }
  }

  result(): Pick<Found, "os" | "arch"> {
    const one = (all: Arch[]) =>
      all.includes("x86_64") ? "x86_64" : (all[0] ?? null);
    if (this.windows.length > 0) {
      return { os: "windows", arch: one(this.windows) };
    }
    if (this.linux.length > 0) return { os: "linux", arch: one(this.linux) };
    return { os: this.mac ? "macos" : null, arch: null };
  }
}

/** The values of the first tag of this name in an XML text. */
function xmlTag(xml: string, tag: string): Map<string, string> {
  const inside = new RegExp(`<(?:[\\w-]+:)?${tag}\\s([^<>]*)>`).exec(xml)?.[1];
  const values = new Map<string, string>();
  for (const [, name = "", value = ""] of (inside ?? "").matchAll(
    /([\w:.-]+)="([^"<>]*)"/g,
  )) {
    values.set(name, unescapeXml(value));
  }
  return values;
}

const entities: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
};
const unescapeXml = (text: string) =>
  text.replace(/&(\w+);/g, (all, name: string) => entities[name] ?? all);

const xmlText = (xml: string, tag: string): string | null => {
  const value = new RegExp(`<${tag}>([^<]*)</${tag}>`).exec(xml)?.[1];
  return value ? clean(unescapeXml(value)) : null;
};

function readMsix(zip: Zip, name: string, first: First): Found {
  const bundle = zip.find("AppxMetadata/AppxBundleManifest.xml");
  const manifest = bundle ?? zip.find("AppxManifest.xml");
  if (!manifest) throw new BadFile();
  const xml = zip.read(manifest, 4 * 1024 * 1024).toString("utf8");
  const identity = xmlTag(xml, "Identity");
  const arches = bundle
    ? [...xml.matchAll(/\sArchitecture="(\w+)"/g)].map((m) => m[1] ?? "")
    : [identity.get("ProcessorArchitecture") ?? "neutral"];
  const arch: Arch = arches.includes("x64")
    ? "x86_64"
    : arches.includes("neutral")
      ? "universal"
      : arches.includes("arm64")
        ? "arm64"
        : arches.includes("x86")
          ? "x86"
          : "other";
  const display = xmlText(xml, "DisplayName");
  const family = xmlTag(xml, "TargetDeviceFamily").get("MinVersion");
  const result = found(/\.appx(bundle)?$/i.test(name) ? "appx" : "msix", {
    os: "windows",
    arch,
    identifier: clean(identity.get("Name")),
    name:
      display && !display.startsWith("ms-resource:")
        ? display
        : clean(identity.get("Name")),
    version: clean(identity.get("Version")),
    minOs: clean(family && `Windows ${family}`),
  });
  first(result);
  const logo = xmlText(xml, "Logo")?.replaceAll("\\", "/");
  if (!logo) return result;
  const stem = logo.replace(/\.png$/i, "");
  const picture = zip.entries
    .filter(
      ({ name, size }) =>
        name.startsWith(stem) && name.endsWith(".png") && size <= MAX_ICON,
    )
    // The sharpest one is usually the largest.
    .sort((a, b) => b.size - a.size)[0];
  return { ...result, icon: iconOf(picture ? zip.read(picture) : null) };
}

function readZip(source: Source, name: string, first: First): Found {
  const zip = openZip(source);
  if (zip.find("AndroidManifest.xml")) return readApk(zip, first);
  if (zip.find("base/manifest/AndroidManifest.xml")) return readAab(zip);
  if (
    zip.find("AppxManifest.xml") ||
    zip.find("AppxMetadata/AppxBundleManifest.xml")
  ) {
    return readMsix(zip, name, first);
  }
  if (zip.entries.some((e) => e.name.endsWith(".apk"))) {
    if (zip.find("toc.pb") || zip.find("splits/base-master.apk")) {
      return readApkBundle(zip, "apks", first);
    }
    if (zip.find("info.json")) return readApkBundle(zip, "apkm", first);
    if (zip.find("manifest.json")) return readApkBundle(zip, "xapk", first);
    if (zip.find("base.apk")) return readApkBundle(zip, "apks", first);
  }
  const contents = new Contents();
  for (const entry of zip.entries) {
    if (!contents.wants(entry.name) || entry.size > 32 * 1024 * 1024) continue;
    try {
      contents.see(zip.read(entry).subarray(0, 4096));
    } catch {
      // A packing we don't read.
    }
  }
  return found("zip", contents.result());
}

const isTar = (start: Buffer) =>
  start.length >= 262 && start.toString("latin1", 257, 262) === "ustar";

async function readPacked(source: Source): Promise<Found> {
  const packing = packingOf(head(source, 6)) ?? "none";
  const peek = new Bytes(unpack(source, packing));
  let start: Buffer;
  try {
    start = (await peek.take(4096)) ?? Buffer.alloc(0);
  } catch {
    // Shorter than that, so no archive.
    start = Buffer.alloc(0);
  }
  await peek.stop();
  const contents = new Contents();
  if (!isTar(start)) {
    // One program, only packed.
    contents.see(start);
    return found("binary", contents.result());
  }
  await readTar(new Bytes(unpack(source, packing)), async (entry) => {
    if (contents.wants(entry.name)) contents.see(await entry.read(4096));
  });
  return found("tar", contents.result());
}

async function readElf(source: Source, first: First): Promise<Found> {
  const start = head(source, 64);
  const arch = elfArch(start);
  const appImage = start.toString("latin1", 8, 10) === "AI";
  if (!appImage) return found("binary", { os: "linux", arch });
  const result = found("appimage", { os: "linux", arch });
  first(result);
  // The kind byte of AppImages with a squashfs, and a whole ELF header.
  if (start.length < 64 || start.readUInt8(10) !== 2) return result;
  // The file system starts where the program ends.
  const wide = start.readUInt8(4) === 2;
  const sections = wide
    ? Number(start.readBigUInt64LE(40))
    : start.readUInt32LE(32);
  const end =
    sections +
    start.readUInt16LE(wide ? 58 : 46) * start.readUInt16LE(wide ? 60 : 48);
  const files = await openSquashfs(slice(source, end));
  const menu = (await files.list("/")).find((n) => n.endsWith(".desktop"));
  const text = menu ? await files.read(menu) : null;
  const values = desktopEntry(text?.toString("utf8") ?? "");
  const named = {
    ...result,
    name: clean(values.get("Name")),
    version: clean(values.get("X-AppImage-Version")),
  };
  first(named);
  for (const path of [`${values.get("Icon") ?? ""}.png`, ".DirIcon"]) {
    const icon = iconOf(await files.read(path));
    if (icon) return { ...named, icon };
  }
  return named;
}

async function readSnap(source: Source, first: First): Promise<Found> {
  const files = await openSquashfs(source);
  const yaml = (await files.read("meta/snap.yaml"))?.toString("utf8");
  if (!yaml) return found("other");
  const value = (key: string) =>
    clean(
      new RegExp(`^${key}:[ \\t]*(.*)$`, "m")
        .exec(yaml)?.[1]
        ?.replace(/^['"]|['"]$/g, ""),
    );
  const arches =
    /^architectures:[ \t]*((?:\[[^\]\n]*\])|(?:\n[ \t]*-[^\n]*)+)/m.exec(
      yaml,
    )?.[1];
  const listed = (arches?.match(/[a-z0-9_]+/g) ?? []).map(archCalled);
  const name = value("name");
  const result = found("snap", {
    os: "linux",
    arch: listed.includes("x86_64") ? "x86_64" : (listed[0] ?? null),
    identifier: name,
    name: value("title") ?? name,
    version: value("version"),
  });
  first(result);
  for (const path of ["meta/gui/icon.png", `meta/gui/${name ?? ""}.png`]) {
    const icon = iconOf(await files.read(path));
    if (icon) return { ...result, icon };
  }
  return result;
}

function readFlatpak(source: Source): Found {
  const text = head(source, 1024 * 1024).toString("latin1");
  const ref =
    /app\/([A-Za-z0-9_.-]{3,200})\/(x86_64|aarch64|i386|arm)\/[A-Za-z0-9_.-]+/.exec(
      text,
    );
  const identifier = clean(ref?.[1]);
  return found("flatpak", {
    os: "linux",
    arch: ref ? archCalled(ref[2] ?? "") : null,
    identifier,
    name: identifier?.split(".").at(-1) ?? null,
  });
}

/**
 * Reads one file. `first` hears what is known early, so a later part that runs
 * out of time does not lose it. Throws BadFile for a broken one.
 */
export async function detect(
  source: Source,
  name: string,
  first: First = () => {},
): Promise<Found> {
  const start = head(source, 512);
  if (start.length < 4) return found("other");
  const magic = start.readUInt32BE(0);
  const text = start.toString("latin1", 0, 8);
  if (text.startsWith("MZ")) return readPe(source);
  if (magic === 0xd0cf11e0) return readMsi(source, first);
  if (magic === 0x504b0304) return readZip(source, name, first);
  if (text === "!<arch>\n") return readDeb(source, first);
  if (magic === 0xedabeedb) return readRpm(source, first);
  if (magic === 0x7f454c46) return readElf(source, first);
  if (text.startsWith("hsqs")) {
    // Node can't unpack LZO, which many snaps are made with to open faster.
    if (start.length >= 22 && start.readUInt16LE(20) === 3) {
      return /\.snap$/i.test(name)
        ? found("snap", { os: "linux" })
        : found("other");
    }
    return readSnap(source, first);
  }
  if (text.startsWith("flatpak")) return readFlatpak(source);
  if (packingOf(start) || isTar(start)) return readPacked(source);
  if (macho.includes(magic)) return found("binary", { os: "macos" });
  // A macOS disk image says so at its end, a macOS installer at its start.
  const trailer =
    source.size > 512 ? source.read(source.size - 512, 4).toString() : "";
  if (trailer === "koly" || text.startsWith("xar!")) {
    return found("other", { os: "macos" });
  }
  return found("other");
}
