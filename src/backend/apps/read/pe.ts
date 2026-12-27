/** Windows programs: processor, name, version, icon and kind of installer. */
import type { Arch, InstallerKind } from "../../../types/apps.ts";
import {
  check,
  clean,
  found,
  iconOf,
  MAX_ICON,
  type Found,
  type Icon,
  type Source,
} from "./source.ts";

const machines: Record<number, Arch> = {
  0x014c: "x86",
  0x8664: "x86_64",
  0xaa64: "arm64",
  0x01c0: "arm",
  0x01c4: "arm",
};

const RT_ICON = 3;
const RT_RCDATA = 10;
const RT_GROUP_ICON = 14;
const RT_VERSION = 16;
const MAX_NODES = 4000;

interface Section {
  name: string;
  virtualAddress: number;
  virtualSize: number;
  rawSize: number;
  raw: number;
}

interface Resource {
  /** A number, or a name. */
  type: number | string;
  name: number | string;
  rva: number;
  size: number;
}

/** Walks the tree of resources: type, name, language. */
function readResources(source: Source, base: number, rootSize: number) {
  const resources: Resource[] = [];
  let nodes = 0;
  const nameAt = (value: number): number | string => {
    if (!(value & 0x80000000)) return value;
    const at = base + (value & 0x7fffffff);
    const length = Math.min(source.read(at, 2).readUInt16LE(0), 100);
    return source.read(at + 2, length * 2).toString("utf16le");
  };
  const walk = (offset: number, path: (number | string)[]) => {
    check(offset + 16 <= rootSize);
    const header = source.read(base + offset, 16);
    const count = header.readUInt16LE(12) + header.readUInt16LE(14);
    nodes += count;
    check(nodes <= MAX_NODES);
    const entries = source.read(base + offset + 16, count * 8);
    for (let i = 0; i < count; i++) {
      const id = nameAt(entries.readUInt32LE(i * 8));
      const to = entries.readUInt32LE(i * 8 + 4);
      if (to & 0x80000000) {
        if (path.length < 2) walk(to & 0x7fffffff, [...path, id]);
      } else if (path.length === 2) {
        const data = source.read(base + to, 16);
        resources.push({
          type: path[0] ?? 0,
          name: path[1] ?? 0,
          rva: data.readUInt32LE(0),
          size: data.readUInt32LE(4),
        });
      }
    }
  };
  walk(0, []);
  return resources;
}

/** The strings of a version resource, like ProductName. */
function versionStrings(data: Buffer): Map<string, string> {
  const strings = new Map<string, string>();
  const aligned = (at: number) => (at + 3) & ~3;
  let nodes = 0;
  const walk = (start: number, end: number, depth: number) => {
    let at = start;
    while (at + 6 <= end && nodes++ < MAX_NODES) {
      const length = data.readUInt16LE(at);
      const valueLength = data.readUInt16LE(at + 2);
      const isText = data.readUInt16LE(at + 4) === 1;
      if (length < 6 || at + length > end) return;
      let keyEnd = at + 6;
      while (keyEnd + 2 <= at + length && data.readUInt16LE(keyEnd) !== 0) {
        keyEnd += 2;
      }
      const key = data.toString("utf16le", at + 6, keyEnd);
      const value = aligned(keyEnd + 2);
      if (depth === 3) {
        const bytes = Math.min(valueLength * 2, at + length - value);
        if (isText && bytes > 1) {
          const text = data.toString("utf16le", value, value + bytes - 2);
          strings.set(key, text.replace(/\0+$/, ""));
        }
      } else {
        // The first node has a value of bytes before its children.
        const skip = depth === 0 ? aligned(value + valueLength) : value;
        walk(skip, at + length, depth + 1);
      }
      at = aligned(at + length);
    }
  };
  walk(0, data.length, 0);
  return strings;
}

/** The best picture of an icon group, as a png or a one picture ico. */
function iconFrom(
  group: Buffer,
  picture: (id: number) => Buffer | null,
): Icon | null {
  check(group.length >= 6);
  const count = Math.min(group.readUInt16LE(4), 64);
  let best: { entry: Buffer; id: number; score: number } | null = null;
  for (let i = 0; i < count && 6 + (i + 1) * 14 <= group.length; i++) {
    const entry = group.subarray(6 + i * 14, 6 + (i + 1) * 14);
    const width = entry.readUInt8(0) || 256;
    const bits = entry.readUInt16LE(6);
    // Around 64 to 256 pixels looks sharp in a list.
    const score = Math.min(width, 256) * 100 + bits;
    if (!best || score > best.score) {
      best = { entry, id: entry.readUInt16LE(12), score };
    }
  }
  if (!best) return null;
  const data = picture(best.id);
  if (!data || data.length > MAX_ICON) return null;
  if (data.length > 8 && data.readUInt32BE(0) === 0x89504e47) {
    return iconOf(data);
  }
  const ico = Buffer.alloc(22 + data.length);
  ico.writeUInt16LE(1, 2);
  ico.writeUInt16LE(1, 4);
  best.entry.copy(ico, 6, 0, 8);
  ico.writeUInt32LE(data.length, 14);
  ico.writeUInt32LE(22, 18);
  data.copy(ico, 22);
  return iconOf(ico);
}

/** Which tool made an installer, from marks it leaves. */
function installerOf(
  source: Source,
  sections: Section[],
  resources: Resource[],
  strings: Map<string, string>,
): InstallerKind {
  if (sections.some(({ name }) => name === ".wixburn")) return "wix";
  const end = Math.max(0, ...sections.map((s) => s.raw + s.rawSize));
  const overlay =
    end < source.size
      ? source.read(end, Math.min(source.size - end, 1024 * 1024))
      : Buffer.alloc(0);
  if (overlay.includes("NullsoftInst")) return "nsis";
  const inno =
    resources.some(({ type, name }) => type === RT_RCDATA && name === 11111) ||
    /Inno Setup/.test(strings.get("Comments") ?? "");
  if (inno) return "inno";
  const words = [...strings.values()].join("\n");
  if (/InstallShield/i.test(words) || overlay.includes("ISSetupStream")) {
    return "installshield";
  }
  if (
    resources.some(({ type }) => type === "DATA") &&
    /squirrel|setup/i.test(words)
  ) {
    return "squirrel";
  }
  return "program";
}

export function readPe(source: Source): Found {
  const dos = source.read(0, 64);
  check(dos.readUInt16LE(0) === 0x5a4d);
  const at = dos.readUInt32LE(0x3c);
  const coff = source.read(at, 24);
  check(coff.readUInt32LE(0) === 0x00004550);
  const machine = machines[coff.readUInt16LE(4)] ?? "other";
  const sectionCount = coff.readUInt16LE(6);
  const optionalSize = coff.readUInt16LE(20);
  check(sectionCount <= 96 && optionalSize >= 96);
  const optional = source.read(at + 24, optionalSize);
  const magic = optional.readUInt16LE(0);
  check(magic === 0x10b || magic === 0x20b);
  const directories = magic === 0x20b ? 112 : 96;
  const major = optional.readUInt16LE(48);
  const minor = optional.readUInt16LE(50);
  const table = source.read(at + 24 + optionalSize, sectionCount * 40);
  const sections: Section[] = [];
  for (let i = 0; i < sectionCount; i++) {
    const row = table.subarray(i * 40, (i + 1) * 40);
    sections.push({
      name: row.toString("latin1", 0, 8).replace(/\0+$/, ""),
      virtualSize: row.readUInt32LE(8),
      virtualAddress: row.readUInt32LE(12),
      rawSize: row.readUInt32LE(16),
      raw: row.readUInt32LE(20),
    });
  }
  const placeOf = (rva: number) => {
    const section = sections.find(
      (s) =>
        rva >= s.virtualAddress &&
        rva < s.virtualAddress + Math.max(s.virtualSize, s.rawSize),
    );
    check(section);
    return section.raw + rva - section.virtualAddress;
  };

  let resources: Resource[] = [];
  let strings = new Map<string, string>();
  let icon: Icon | null = null;
  // A program with broken resources is still a program.
  try {
    if (optional.length >= directories + 24) {
      const rva = optional.readUInt32LE(directories + 16);
      const size = optional.readUInt32LE(directories + 20);
      if (rva && size) resources = readResources(source, placeOf(rva), size);
    }
    const dataOf = (resource: Resource) =>
      source.read(placeOf(resource.rva), Math.min(resource.size, 4_000_000));
    const version = resources.find(({ type }) => type === RT_VERSION);
    if (version) strings = versionStrings(dataOf(version));
    const group = resources.find(({ type }) => type === RT_GROUP_ICON);
    if (group) {
      icon = iconFrom(dataOf(group), (id) => {
        const one = resources.find(
          ({ type, name }) => type === RT_ICON && name === id,
        );
        return one && one.size <= MAX_ICON ? dataOf(one) : null;
      });
    }
  } catch {
    // What was found until here stays.
  }

  const installer = installerOf(source, sections, resources, strings);
  return found("exe", {
    os: "windows",
    installer,
    // An installer is often 32 bit and installs a 64 bit app.
    arch: installer === "program" || machine === "arm64" ? machine : null,
    name: clean(strings.get("ProductName") ?? strings.get("FileDescription")),
    version: clean(strings.get("ProductVersion") ?? strings.get("FileVersion")),
    minOs:
      major >= 6
        ? `Windows ${major === 10 ? "10" : `${major}.${minor}`}`
        : null,
    icon,
  });
}
