/** Linux packages: deb, rpm and the programs and menu entries in them. */
import type { Arch } from "../../../types/apps.ts";
import {
  check,
  clean,
  found,
  iconOf,
  MAX_ICON,
  slice,
  type Found,
  type Icon,
  type Source,
} from "./source.ts";
import {
  Bytes,
  packingOf,
  readCpio,
  readTar,
  unpack,
  type Entry,
} from "./stream.ts";

const elfMachines: Record<number, Arch> = {
  3: "x86",
  62: "x86_64",
  183: "arm64",
  40: "arm",
};

/** The processor of an ELF program, or null when it is none. */
export function elfArch(start: Buffer): Arch | null {
  if (start.length < 20 || start.readUInt32BE(0) !== 0x7f454c46) return null;
  const little = start.readUInt8(5) !== 2;
  const machine = little ? start.readUInt16LE(18) : start.readUInt16BE(18);
  return elfMachines[machine] ?? "other";
}

const archNames: Record<string, Arch> = {
  amd64: "x86_64",
  x86_64: "x86_64",
  i386: "x86",
  i686: "x86",
  arm64: "arm64",
  aarch64: "arm64",
  armhf: "arm",
  armel: "arm",
  armv7hl: "arm",
  all: "universal",
  noarch: "universal",
  any: "universal",
};
export const archCalled = (name: string): Arch => archNames[name] ?? "other";

/** The values of a menu entry file, without translations. */
export function desktopEntry(text: string): Map<string, string> {
  const values = new Map<string, string>();
  let inside = false;
  for (const line of text.split("\n")) {
    if (line.startsWith("[")) inside = line.trim() === "[Desktop Entry]";
    const at = line.indexOf("=");
    if (inside && at > 0 && !line.slice(0, at).includes("[")) {
      values.set(line.slice(0, at).trim(), line.slice(at + 1).trim());
    }
  }
  return values;
}

const DESKTOP = /(^|\/)usr\/(local\/)?share\/applications\/[^/]+\.desktop$/;
const ICON = /(^|\/)usr\/share\/(icons\/.*|pixmaps\/)[^/]+\.png$/;

/** Looks out for the menu entry and pictures while files go by. */
class Menu {
  private readonly entries: { path: string; text: string }[] = [];
  private readonly icons = new Map<string, Buffer>();
  private bytes = 0;

  async see(entry: Entry): Promise<void> {
    const { name, size } = entry;
    if (DESKTOP.test(name) && size <= 65_536 && this.entries.length < 20) {
      const data = await entry.read(65_536);
      this.entries.push({ path: name, text: data.toString("utf8") });
    } else if (
      ICON.test(name) &&
      size <= MAX_ICON &&
      this.icons.size < 40 &&
      this.bytes + size <= 10 * MAX_ICON
    ) {
      this.bytes += size;
      this.icons.set(name, await entry.read(MAX_ICON));
    }
  }

  private iconNamed(name: string): Icon | null {
    const size = (path: string) => Number(/\/(\d+)x\d+\//.exec(path)?.[1] ?? 0);
    // Close to 128 pixels is enough and small.
    const [best] = [...this.icons.keys()]
      .filter((path) => path.endsWith(`/${name}.png`))
      .sort((a, b) => Math.abs(size(a) - 128) - Math.abs(size(b) - 128));
    return iconOf(best ? this.icons.get(best) : null);
  }

  result(): { name: string | null; icon: Icon | null } {
    const all = this.entries.map(({ text }) => desktopEntry(text));
    const main =
      all.find((one) => one.get("NoDisplay") !== "true") ?? all[0] ?? null;
    const icon = main?.get("Icon") ?? "";
    return {
      name: clean(main?.get("Name")),
      icon: this.iconNamed(icon.replace(/^.*\/|\.png$/g, "")),
    };
  }
}

/** The members of an ar file, which is what a deb is. */
function arMembers(source: Source) {
  check(source.read(0, 8).toString("latin1") === "!<arch>\n");
  const members: { name: string; content: Source }[] = [];
  let at = 8;
  while (at + 60 <= source.size && members.length < 16) {
    const header = source.read(at, 60).toString("latin1");
    const size = Number(header.slice(48, 58).trim());
    check(Number.isSafeInteger(size) && size >= 0);
    members.push({
      name: header.slice(0, 16).trim().replace(/\/$/, ""),
      content: slice(source, at + 60, size),
    });
    at += 60 + size + (size % 2);
  }
  return members;
}

const unpackedTar = (content: Source) => {
  const packing = packingOf(content.read(0, Math.min(6, content.size)));
  return new Bytes(unpack(content, packing ?? "none"));
};

/** The fields of a deb control file. */
function controlFields(text: string): Map<string, string> {
  const fields = new Map<string, string>();
  for (const line of text.split("\n")) {
    const match = /^([A-Za-z][A-Za-z0-9-]*):\s*(.*)$/.exec(line);
    if (match) fields.set(match[1] ?? "", match[2] ?? "");
  }
  return fields;
}

/** The newest glibc the dependencies ask for. */
function glibcNeeded(versions: string[]): string | null {
  const [newest] = versions.sort((a, b) =>
    b.localeCompare(a, "en", { numeric: true }),
  );
  return newest ? `glibc ${newest}` : null;
}

export async function readDeb(
  source: Source,
  first: (found: Found) => void,
): Promise<Found> {
  const members = arMembers(source);
  check(members[0]?.name === "debian-binary");
  const control = members.find(({ name }) => name.startsWith("control.tar"));
  check(control);
  let fields = new Map<string, string>();
  await readTar(unpackedTar(control.content), async (entry) => {
    if (entry.name === "control") {
      fields = controlFields((await entry.read(65_536)).toString("utf8"));
    }
  });
  check(fields.has("Package"));
  const libc = [
    ...(fields.get("Depends") ?? "").matchAll(/libc6 \(>= ([0-9.]+)\)/g),
  ].map((match) => match[1] ?? "");
  const result = found("deb", {
    os: "linux",
    arch: archCalled(fields.get("Architecture") ?? ""),
    identifier: clean(fields.get("Package")),
    name: clean(fields.get("Package")),
    version: clean(fields.get("Version")),
    minOs: glibcNeeded(libc),
  });
  first(result);

  const data = members.find(({ name }) => name.startsWith("data.tar"));
  if (!data) return result;
  const menu = new Menu();
  const bytes = unpackedTar(data.content);
  await readTar(bytes, (entry) => menu.see(entry));
  const { name, icon } = menu.result();
  return { ...result, name: name ?? result.name, icon };
}

/** One header of an rpm: a table of tags and the data they point to. */
function rpmHeader(source: Source, at: number) {
  const start = source.read(at, 16);
  check(start.readUInt32BE(0) === 0x8eade801);
  const count = start.readUInt32BE(8);
  const size = start.readUInt32BE(12);
  check(count <= 10_000 && size <= 32 * 1024 * 1024);
  const index = source.read(at + 16, count * 16);
  const data = source.read(at + 16 + count * 16, size);
  const tags = new Map<
    number,
    { type: number; offset: number; count: number }
  >();
  for (let i = 0; i < count; i++) {
    tags.set(index.readUInt32BE(i * 16), {
      type: index.readUInt32BE(i * 16 + 4),
      offset: index.readUInt32BE(i * 16 + 8),
      count: index.readUInt32BE(i * 16 + 12),
    });
  }
  const strings = (tag: number): string[] => {
    const one = tags.get(tag);
    // 6 is a string, 8 a list of them, 9 one with translations.
    if (!one || ![6, 8, 9].includes(one.type)) return [];
    const all: string[] = [];
    let from = one.offset;
    const wanted = one.type === 6 ? 1 : Math.min(one.count, 5000);
    while (all.length < wanted && from < data.length) {
      const end = data.indexOf(0, from);
      if (end < 0) break;
      all.push(data.toString("utf8", from, end));
      from = end + 1;
    }
    return all;
  };
  return { strings, end: at + 16 + count * 16 + size };
}

export async function readRpm(
  source: Source,
  first: (found: Found) => void,
): Promise<Found> {
  check(source.read(0, 4).readUInt32BE(0) === 0xedabeedb);
  const signature = rpmHeader(source, 96);
  // The next header starts at a multiple of 8.
  const header = rpmHeader(source, Math.ceil(signature.end / 8) * 8);
  const one = (tag: number) => clean(header.strings(tag)[0]);
  const name = one(1000);
  check(name);
  const [version, release] = [one(1001), one(1002)];
  const libc = header
    .strings(1049)
    .map((need) => /^libc\.so\.6\(GLIBC_([0-9.]+)\)/.exec(need)?.[1])
    .filter((need) => need !== undefined);
  const result = found("rpm", {
    os: "linux",
    arch: archCalled(one(1022) ?? ""),
    identifier: name,
    name,
    version: version && release ? `${version}-${release}` : version,
    minOs: glibcNeeded(libc),
  });
  first(result);

  const payload = slice(source, header.end);
  const packing = packingOf(payload.read(0, Math.min(6, payload.size)));
  if (!packing) return result;
  const menu = new Menu();
  await readCpio(new Bytes(unpack(payload, packing)), (entry) =>
    menu.see(entry),
  );
  const seen = menu.result();
  return { ...result, name: seen.name ?? name, icon: seen.icon };
}
