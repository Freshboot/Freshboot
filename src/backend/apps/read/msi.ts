/**
 * An MSI is a compound file (a small file system) holding a database. The
 * name and version are rows of its Property table.
 */
import { readPe } from "./pe.ts";
import {
  check,
  clean,
  found,
  iconOf,
  type Found,
  type Icon,
  type Source,
  bufferSource,
} from "./source.ts";

const FREE = 0xfffffffa;
const MAX_STREAM = 16 * 1024 * 1024;

/** The streams of a compound file, by their (decoded) name. */
function compoundFile(source: Source) {
  const head = source.read(0, 512);
  check(head.toString("hex", 0, 8) === "d0cf11e0a1b11ae1");
  const shift = head.readUInt16LE(30);
  check(shift === 9 || shift === 12);
  const size = 1 << shift;
  const sector = (n: number) => {
    const at = (n + 1) * size;
    check(n < FREE && at < source.size);
    // The last sector of a file can be cut short.
    const data = Buffer.alloc(size);
    source.read(at, Math.min(size, source.size - at)).copy(data);
    return data;
  };
  const sectors = Math.ceil(source.size / size);
  check(sectors <= 4_000_000);

  // Which sectors hold the table of which sector comes next.
  const fatSectors: number[] = [];
  for (let i = 0; i < 109; i++) {
    const n = head.readUInt32LE(76 + i * 4);
    if (n < FREE) fatSectors.push(n);
  }
  let extra = head.readUInt32LE(68);
  for (let i = 0; extra < FREE; i++) {
    check(i < 1000);
    const data = sector(extra);
    for (let at = 0; at < size - 4; at += 4) {
      const n = data.readUInt32LE(at);
      if (n < FREE) fatSectors.push(n);
    }
    extra = data.readUInt32LE(size - 4);
  }
  check(fatSectors.length * (size / 4) <= sectors + size);
  const fat = Buffer.concat(fatSectors.map(sector));

  const chain = (start: number, table: Buffer, limit: number) => {
    const all: number[] = [];
    for (let n = start; n < FREE; n = table.readUInt32LE(n * 4)) {
      check(all.length < limit && n * 4 + 4 <= table.length);
      all.push(n);
    }
    return all;
  };
  const whole = (start: number, limit = MAX_STREAM) => {
    const parts = chain(start, fat, Math.ceil(limit / size));
    return Buffer.concat(parts.map(sector));
  };

  const directory = whole(head.readUInt32LE(48));
  const entries: {
    name: string;
    type: number;
    start: number;
    size: number;
  }[] = [];
  for (let at = 0; at + 128 <= directory.length; at += 128) {
    const length = directory.readUInt16LE(at + 64);
    entries.push({
      name: decodeName(
        directory.toString("utf16le", at, at + Math.min(64, length) - 2),
      ),
      type: directory.readUInt8(at + 66),
      start: directory.readUInt32LE(at + 116),
      size: directory.readUInt32LE(at + 120),
    });
  }
  const root = entries[0];
  check(root?.type === 5);
  const byName = new Map(
    entries.filter((e) => e.type === 2).map((e) => [e.name, e]),
  );
  let mini: { data: Buffer; table: Buffer } | null = null;

  return (name: string): Buffer | null => {
    const entry = byName.get(name);
    if (!entry || entry.size > MAX_STREAM) return null;
    if (entry.size >= head.readUInt32LE(56)) {
      return whole(entry.start, entry.size + size).subarray(0, entry.size);
    }
    // Small streams live in 64 byte pieces inside the root's stream.
    mini ??= {
      data: whole(root.start, root.size + size),
      table: whole(head.readUInt32LE(60)),
    };
    const { data, table } = mini;
    return Buffer.concat(
      chain(entry.start, table, Math.ceil(entry.size / 64) + 1).map((n) => {
        check(n * 64 + 64 <= data.length);
        return data.subarray(n * 64, n * 64 + 64);
      }),
    ).subarray(0, entry.size);
  };
}

const alphabet =
  "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz._";

/** MSI packs two characters of a stream name into one. Tables start with "!". */
function decodeName(name: string): string {
  let plain = "";
  for (const char of name) {
    const code = char.charCodeAt(0);
    if (code >= 0x3800 && code < 0x4800) {
      const both = code - 0x3800;
      plain += alphabet.charAt(both & 63) + alphabet.charAt(both >> 6);
    } else if (code >= 0x4800 && code < 0x4840) {
      plain += alphabet.charAt(code - 0x4800);
    } else {
      plain += code === 0x4840 ? "!" : char;
    }
  }
  return plain;
}

/** The strings of the database, which tables name by number. */
function strings(pool: Buffer, data: Buffer) {
  check(pool.length >= 4);
  const wide = (pool.readUInt16LE(2) & 0x8000) !== 0;
  const all: string[] = [""];
  let at = 0;
  for (let i = 4; i + 4 <= pool.length; i += 4) {
    let length = pool.readUInt16LE(i);
    const uses = pool.readUInt16LE(i + 2);
    // A long string says its length in the next entry.
    if (length === 0 && uses !== 0) {
      i += 4;
      check(i + 4 <= pool.length);
      length = pool.readUInt32LE(i);
    }
    all.push(data.toString("utf8", at, at + Math.min(length, 4096)));
    at += length;
    check(all.length <= 500_000);
  }
  return { all, refSize: wide ? 3 : 2 };
}

/** The processor, from the summary of the file. */
function templateOf(data: Buffer): string {
  check(data.length >= 48 && data.readUInt16LE(0) === 0xfffe);
  const section = data.readUInt32LE(44);
  check(section + 8 <= data.length);
  const count = data.readUInt32LE(section + 4);
  check(count <= 100 && section + 8 + count * 8 <= data.length);
  for (let i = 0; i < count; i++) {
    if (data.readUInt32LE(section + 8 + i * 8) !== 7) continue;
    const at = section + data.readUInt32LE(section + 12 + i * 8);
    check(at + 8 <= data.length && data.readUInt32LE(at) === 30);
    const length = data.readUInt32LE(at + 4);
    check(length <= 256);
    return data.toString("latin1", at + 8, at + 8 + length);
  }
  return "";
}

export function readMsi(source: Source, first: (found: Found) => void): Found {
  const stream = compoundFile(source);
  const pool = stream("!_StringPool");
  const data = stream("!_StringData");
  const table = stream("!Property");
  check(pool && data && table);
  const { all, refSize } = strings(pool, data);
  const rows = Math.floor(table.length / (refSize * 2));
  const properties = new Map<string, string>();
  for (let row = 0; row < Math.min(rows, 5000); row++) {
    // All names come first, then all values.
    const key = table.readUIntLE(row * refSize, refSize);
    const value = table.readUIntLE((rows + row) * refSize, refSize);
    properties.set(all[key] ?? "", all[value] ?? "");
  }
  let template = "";
  try {
    const summary = stream("\u0005SummaryInformation");
    if (summary) template = templateOf(summary);
  } catch {
    // Without it the processor stays unknown.
  }
  const platform = template.split(";")[0]?.toLowerCase() ?? "";
  const result = found("msi", {
    os: "windows",
    arch:
      platform === "x64" || platform === "amd64"
        ? "x86_64"
        : platform === "arm64"
          ? "arm64"
          : platform === "intel"
            ? "x86"
            : null,
    name: clean(properties.get("ProductName")),
    identifier: clean(properties.get("UpgradeCode")),
    version: clean(properties.get("ProductVersion")),
  });
  first(result);

  let icon: Icon | null = null;
  try {
    const named = properties.get("ARPPRODUCTICON");
    const raw = named ? stream(`Icon.${named}`) : null;
    if (raw) {
      icon =
        raw.toString("latin1", 0, 2) === "MZ"
          ? readPe(bufferSource(raw)).icon
          : iconOf(raw);
    }
  } catch {
    // An icon is a bonus.
  }
  return { ...result, icon };
}
