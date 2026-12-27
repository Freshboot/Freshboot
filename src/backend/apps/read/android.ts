/**
 * Android apps: an APK, a bundle of split APKs (apks, xapk, apkm) and an AAB.
 * An APK keeps its manifest as binary XML and its names and pictures in
 * resources.arsc, both chunks of one format.
 */
import type { Arch } from "../../../types/apps.ts";
import {
  bufferSource,
  check,
  clean,
  found,
  iconOf,
  MAX_ICON,
  type Found,
  type Icon,
  type Source,
} from "./source.ts";
import { openZip, type Zip, type ZipEntry } from "./zip.ts";

const versions: Record<number, string> = {
  21: "5.0",
  22: "5.1",
  23: "6",
  24: "7.0",
  25: "7.1",
  26: "8.0",
  27: "8.1",
  28: "9",
  29: "10",
  30: "11",
  31: "12",
  32: "12L",
  33: "13",
  34: "14",
  35: "15",
  36: "16",
  37: "17",
};
const androidVersion = (api: number | null): string | null =>
  api && api > 0 && api < 1000
    ? `Android ${versions[api] ?? `API ${api}`}`
    : null;

const abis: Record<string, Arch> = {
  "arm64-v8a": "arm64",
  arm64_v8a: "arm64",
  "armeabi-v7a": "arm",
  armeabi_v7a: "arm",
  armeabi: "arm",
  x86_64: "x86_64",
  x86: "x86",
};

/** Which processors the native code is for. Without any, all of them. */
function archOfAbis(names: Iterable<string>): Arch {
  const all = new Set<Arch>();
  for (const name of names) {
    const arch = abis[name];
    if (arch) all.add(arch);
  }
  if (all.size === 0) return "universal";
  const x64 = all.has("x86_64");
  const arm = all.has("arm64") || all.has("arm");
  if (x64 && arm) return "universal";
  if (x64) return "x86_64";
  if (all.has("arm64")) return "arm64";
  return all.has("arm") ? "arm" : "x86";
}

/** The ABI folders and split names among the files of a zip. */
const abisIn = (zip: Zip): string[] =>
  zip.entries.flatMap(({ name }) => {
    const lib = /(?:^|\/)lib\/([^/]+)\//.exec(name)?.[1];
    const split = /(?:config\.|base-)([a-z0-9_]+?)(?:_\d)?\.apk$/.exec(name);
    return [lib, split?.[1]].filter((one) => one !== undefined);
  });

interface Chunk {
  type: number;
  headerSize: number;
  data: Buffer;
}

function chunkAt(data: Buffer, at: number): Chunk {
  check(at + 8 <= data.length);
  const headerSize = data.readUInt16LE(at + 2);
  const size = data.readUInt32LE(at + 4);
  check(headerSize >= 8 && size >= headerSize && at + size <= data.length);
  return {
    type: data.readUInt16LE(at),
    headerSize,
    data: data.subarray(at, at + size),
  };
}

function* chunks(data: Buffer, from: number): Generator<Chunk> {
  let at = from;
  for (let i = 0; i < 100_000 && at + 8 <= data.length; i++) {
    const chunk = chunkAt(data, at);
    yield chunk;
    at += chunk.data.length;
  }
}

type Strings = (index: number) => string | null;

function stringPool(chunk: Chunk): Strings {
  const { data, headerSize } = chunk;
  check(chunk.type === 1 && headerSize >= 28);
  const count = data.readUInt32LE(8);
  const utf8 = (data.readUInt32LE(16) & 0x100) !== 0;
  const start = data.readUInt32LE(20);
  check(headerSize + count * 4 <= data.length);
  return (index) => {
    if (index < 0 || index >= count) return null;
    let at = start + data.readUInt32LE(headerSize + index * 4);
    const byte = () => {
      check(at < data.length);
      return data.readUInt8(at++);
    };
    if (utf8) {
      // The length in characters comes first and is not needed.
      if (byte() & 0x80) byte();
      let length = byte();
      if (length & 0x80) length = ((length & 0x7f) << 8) | byte();
      check(at + length <= data.length);
      return data.toString("utf8", at, at + Math.min(length, 4096));
    }
    check(at + 2 <= data.length);
    let length = data.readUInt16LE(at);
    at += 2;
    if (length & 0x8000) {
      check(at + 2 <= data.length);
      length = (length & 0x7fff) * 0x10000 + data.readUInt16LE(at);
      at += 2;
    }
    check(at + length * 2 <= data.length);
    return data.toString("utf16le", at, at + Math.min(length, 4096) * 2);
  };
}

type Value = { ref: number } | { text: string } | { number: number } | null;

function typedValue(type: number, data: number, strings: Strings): Value {
  if (type === 1 || type === 7) return { ref: data };
  if (type === 3) {
    const text = strings(data);
    return text === null ? null : { text };
  }
  if (type >= 0x10 && type <= 0x1f) return { number: data };
  return null;
}

/** The elements of a manifest with their attributes. */
interface Element {
  name: string;
  attribute(name: string): Value;
}

const attributeIds: Record<number, string> = {
  0x01010001: "label",
  0x01010002: "icon",
  0x01010003: "name",
  0x0101020c: "minSdkVersion",
  0x0101021b: "versionCode",
  0x0101021c: "versionName",
  0x0101052c: "roundIcon",
};

function readBinaryXml(data: Buffer): Element[] {
  const file = chunkAt(data, 0);
  check(file.type === 3);
  let strings: Strings = () => null;
  const ids: number[] = [];
  const elements: Element[] = [];
  for (const chunk of chunks(file.data, file.headerSize)) {
    if (chunk.type === 1) strings = stringPool(chunk);
    if (chunk.type === 0x180) {
      for (let at = chunk.headerSize; at + 4 <= chunk.data.length; at += 4) {
        ids.push(chunk.data.readUInt32LE(at));
      }
    }
    if (chunk.type !== 0x102 || elements.length >= 5000) continue;
    const body = chunk.data.subarray(chunk.headerSize);
    check(body.length >= 20);
    const start = body.readUInt16LE(8);
    const size = body.readUInt16LE(10);
    const count = body.readUInt16LE(12);
    check(size >= 20 && count <= 1000 && start + size * count <= body.length);
    const attributes = new Map<string, Value>();
    for (let i = 0; i < count; i++) {
      const at = start + i * size;
      const nameIndex = body.readUInt32LE(at + 4);
      // Names can be stripped, then only the number says which it is.
      const name = attributeIds[ids[nameIndex] ?? 0] ?? strings(nameIndex);
      const raw = strings(body.readInt32LE(at + 8));
      const value = typedValue(
        body.readUInt8(at + 15),
        body.readUInt32LE(at + 16),
        strings,
      );
      if (name) attributes.set(name, raw === null ? value : { text: raw });
    }
    elements.push({
      name: strings(body.readUInt32LE(4)) ?? "",
      attribute: (name) => attributes.get(name) ?? null,
    });
  }
  return elements;
}

interface Choice {
  language: string;
  density: number;
  value: Value;
}

/** Looks a resource up, with every language and screen it is made for. */
function resourceTable(data: Buffer) {
  const table = chunkAt(data, 0);
  check(table.type === 2);
  let strings: Strings = () => null;
  const packages: Chunk[] = [];
  for (const chunk of chunks(table.data, table.headerSize)) {
    if (chunk.type === 1) strings = stringPool(chunk);
    if (chunk.type === 0x200) packages.push(chunk);
  }

  const entryIn = (chunk: Chunk, index: number): number | null => {
    const { data, headerSize } = chunk;
    const flags = data.readUInt8(9);
    const count = data.readUInt32LE(12);
    check(count <= 0x10000);
    if (flags & 1) {
      check(headerSize + count * 4 <= data.length);
      for (let i = 0; i < count; i++) {
        const at = headerSize + i * 4;
        if (data.readUInt16LE(at) === index) {
          return data.readUInt16LE(at + 2) * 4;
        }
      }
      return null;
    }
    if (index >= count) return null;
    if (flags & 2) {
      check(headerSize + count * 2 <= data.length);
      const offset = data.readUInt16LE(headerSize + index * 2);
      return offset === 0xffff ? null : offset * 4;
    }
    check(headerSize + count * 4 <= data.length);
    const offset = data.readUInt32LE(headerSize + index * 4);
    return offset === 0xffffffff ? null : offset;
  };

  return (id: number): Choice[] => {
    const wanted = {
      package: id >>> 24,
      type: (id >>> 16) & 0xff,
      entry: id & 0xffff,
    };
    const choices: Choice[] = [];
    for (const one of packages) {
      check(one.headerSize >= 12);
      if (one.data.readUInt32LE(8) !== wanted.package) continue;
      for (const chunk of chunks(one.data, one.headerSize)) {
        if (chunk.type !== 0x201 || choices.length >= 500) continue;
        const { data, headerSize } = chunk;
        check(headerSize >= 36);
        if (data.readUInt8(8) !== wanted.type) continue;
        const offset = entryIn(chunk, wanted.entry);
        if (offset === null) continue;
        const at = data.readUInt32LE(16) + offset;
        check(at + 8 <= data.length);
        const flags = data.readUInt16LE(at + 2);
        let value: Value;
        if (flags & 8) {
          value = typedValue(flags >> 8, data.readUInt32LE(at + 4), strings);
        } else {
          // Lists of values are not names or pictures.
          if (flags & 1) continue;
          check(at + 16 <= data.length);
          value = typedValue(
            data.readUInt8(at + 11),
            data.readUInt32LE(at + 12),
            strings,
          );
        }
        choices.push({
          language: data.toString("latin1", 28, 30).replace(/\0/g, ""),
          density: data.readUInt16LE(34),
          value,
        });
      }
    }
    return choices;
  };
}

type Lookup = ReturnType<typeof resourceTable>;

/** The English or default text of a value, following references. */
function textOf(value: Value, lookup: Lookup | null): string | null {
  let current = value;
  for (let depth = 0; depth < 5 && current; depth++) {
    if ("text" in current) return current.text;
    if (!("ref" in current) || !lookup) return null;
    const choices = lookup(current.ref);
    const best =
      choices.find((c) => c.language === "") ??
      choices.find((c) => c.language === "en");
    current = best?.value ?? null;
  }
  return null;
}

function iconFrom(zip: Zip, value: Value, lookup: Lookup | null): Icon | null {
  if (!value || !("ref" in value) || !lookup) return null;
  const files = lookup(value.ref)
    .flatMap(({ density, value }) =>
      value && "text" in value && /\.(png|webp)$/i.test(value.text)
        ? [{ path: value.text, density: density >= 0xfffe ? 0 : density }]
        : [],
    )
    // Close to 320 dots is sharp and small.
    .sort((a, b) => Math.abs(a.density - 320) - Math.abs(b.density - 320));
  for (const { path } of files.slice(0, 3)) {
    const entry = zip.find(path);
    const icon = entry && entry.size <= MAX_ICON && iconOf(zip.read(entry));
    if (icon) return icon;
  }
  return null;
}

export function readApk(zip: Zip, first: (found: Found) => void): Found {
  const manifest = zip.find("AndroidManifest.xml");
  check(manifest);
  const elements = readBinaryXml(zip.read(manifest, 4 * 1024 * 1024));
  const root = elements.find((e) => e.name === "manifest");
  check(root);
  const application = elements.find((e) => e.name === "application");
  const sdk = elements.find((e) => e.name === "uses-sdk");
  const number = sdk?.attribute("minSdkVersion");
  const identifier = clean(textOf(root.attribute("package"), null));
  const version = root.attribute("versionName");
  const code = root.attribute("versionCode");
  const result = found("apk", {
    os: "android",
    arch: archOfAbis(abisIn(zip)),
    identifier,
    name: identifier,
    version: clean(textOf(version, null)),
    minOs: androidVersion(number && "number" in number ? number.number : null),
  });
  if (!result.version && code && "number" in code) {
    result.version = String(code.number);
  }
  first(result);

  // Names and pictures are a bonus, a broken table keeps what we have.
  try {
    const table = zip.find("resources.arsc");
    const lookup = table ? resourceTable(zip.read(table)) : null;
    const label = application?.attribute("label") ?? null;
    return {
      ...result,
      name: clean(textOf(label, lookup)) ?? result.name,
      version: clean(textOf(version, lookup)) ?? result.version,
      icon:
        iconFrom(zip, application?.attribute("icon") ?? null, lookup) ??
        iconFrom(zip, application?.attribute("roundIcon") ?? null, lookup),
    };
  } catch {
    return result;
  }
}

/** The entry of a zip as something to read again. */
function inside(zip: Zip, entry: ZipEntry): Source {
  return zip.source(entry) ?? bufferSource(zip.read(entry));
}

const baseApk = [
  "base.apk",
  "splits/base-master.apk",
  "universal.apk",
  "standalones/standalone-x86_64_xxhdpi.apk",
];

function json(zip: Zip, name: string): Record<string, unknown> {
  const entry = zip.find(name);
  if (!entry) return {};
  try {
    const value: unknown = JSON.parse(
      zip
        .read(entry, 1024 * 1024)
        .toString("utf8")
        .replace(/^\uFEFF/, ""),
    );
    return value && typeof value === "object"
      ? (value as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

const textIn = (value: unknown): string | null =>
  typeof value === "string"
    ? clean(value)
    : typeof value === "number"
      ? String(value)
      : null;

export function readApkBundle(
  zip: Zip,
  kind: "apks" | "xapk" | "apkm",
  first: (found: Found) => void,
): Found {
  // What the makers of xapk and apkm files write next to the APKs.
  const xapk = json(zip, "manifest.json");
  const apkm = json(zip, "info.json");
  const api = Number(xapk.min_sdk_version ?? apkm.min_api);
  const result = found(kind, {
    os: "android",
    arch: archOfAbis(abisIn(zip)),
    identifier: textIn(xapk.package_name ?? apkm.pname),
    name: textIn(xapk.name ?? apkm.app_name ?? apkm.apk_title),
    version: textIn(xapk.version_name ?? apkm.release_version),
    minOs: androidVersion(Number.isInteger(api) ? api : null),
  });
  const picture = zip.find("icon.png");
  if (picture && picture.size <= MAX_ICON) {
    result.icon = iconOf(zip.read(picture));
  }
  first(result);

  const apks = zip.entries.filter((e) => e.name.endsWith(".apk"));
  const base =
    baseApk.map((name) => zip.find(name)).find(Boolean) ??
    apks.find((e) => e.name === `${result.identifier}.apk`) ??
    apks.find((e) => !/config\./.test(e.name));
  check(apks.length > 0);
  if (!base) return result;
  try {
    const inner = openZip(inside(zip, base));
    const apk = readApk(inner, () => {});
    const arch = archOfAbis([...abisIn(zip), ...abisIn(inner)]);
    return {
      ...result,
      arch,
      identifier: result.identifier ?? apk.identifier,
      name: result.name ?? apk.name,
      version: result.version ?? apk.version,
      minOs: result.minOs ?? apk.minOs,
      icon: result.icon ?? apk.icon,
    };
  } catch {
    return result;
  }
}

/** One message of the protobuf format, by field number. */
function message(data: Buffer): Map<number, (Buffer | number)[]> {
  const fields = new Map<number, (Buffer | number)[]>();
  let at = 0;
  const varint = () => {
    let value = 0;
    for (let shift = 1; shift <= 2 ** 63; shift *= 128) {
      check(at < data.length);
      const byte = data.readUInt8(at++);
      value += (byte & 0x7f) * shift;
      if (byte < 0x80) return value;
    }
    check(false);
    return 0;
  };
  for (let count = 0; at < data.length; count++) {
    check(count < 100_000);
    const tag = varint();
    const wire = tag % 8;
    let value: Buffer | number;
    if (wire === 0) value = varint();
    else if (wire === 2) {
      const length = varint();
      check(at + length <= data.length);
      value = data.subarray(at, (at += length));
    } else {
      check(wire === 1 || wire === 5);
      const length = wire === 1 ? 8 : 4;
      check(at + length <= data.length);
      value = data.subarray(at, (at += length));
    }
    const field = Math.floor(tag / 8);
    const list = fields.get(field);
    if (list) list.push(value);
    else fields.set(field, [value]);
  }
  return fields;
}

const sub = (fields: Map<number, (Buffer | number)[]>, field: number) =>
  (fields.get(field) ?? []).filter((v) => typeof v !== "number");

/** An element of the protobuf XML an AAB keeps its manifest as. */
function element(node: Buffer) {
  const [data] = sub(message(node), 1);
  if (!data) return null;
  const fields = message(data);
  const attributes = new Map<string, string>();
  for (const raw of sub(fields, 4)) {
    const one = message(raw);
    const name = sub(one, 2)[0]?.toString("utf8");
    const value = sub(one, 3)[0]?.toString("utf8") ?? "";
    if (name) attributes.set(name, value);
  }
  return {
    name: sub(fields, 3)[0]?.toString("utf8") ?? "",
    attributes,
    children: sub(fields, 5),
  };
}

export function readAab(zip: Zip): Found {
  const manifest = zip.find("base/manifest/AndroidManifest.xml");
  check(manifest);
  const root = element(zip.read(manifest, 4 * 1024 * 1024));
  check(root?.name === "manifest");
  const children = root.children.slice(0, 1000).map(element);
  const named = (name: string) => children.find((c) => c?.name === name);
  const label = named("application")?.attributes.get("label");
  const identifier = clean(root.attributes.get("package"));
  return found("aab", {
    os: "android",
    arch: archOfAbis(abisIn(zip)),
    identifier,
    name: clean(label?.startsWith("@") ? null : label) ?? identifier,
    version: clean(root.attributes.get("versionName")),
    minOs: androidVersion(
      Number(named("uses-sdk")?.attributes.get("minSdkVersion")) || null,
    ),
  });
}
