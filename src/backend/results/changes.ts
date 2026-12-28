/** Reads the lists of what an app changed in a machine. */
import fs from "node:fs";
import readline from "node:readline";
import {
  ChangeEntry,
  ChangeSummary,
  type ChangeFilter,
  type ChangeFolder,
  type ChangePage,
  type ChangeSection,
  type ChangeTree,
  type ComparedEntry,
} from "../../types/changes.ts";
import { Problem } from "../http/errors.ts";

export interface ChangeList {
  summary: ChangeSummary;
  entries: ChangeEntry[];
}

/** A host does not send more. */
const MOST_ENTRIES = 150_000;
/** Lists that were read last. They can't change, and are slow to read. */
const KEEP = 3;
const lists = new Map<string, Promise<ChangeList>>();

async function read(file: string): Promise<ChangeList> {
  const lines = readline.createInterface({
    input: fs.createReadStream(file),
    crlfDelay: Infinity,
  });
  let summary: ChangeSummary | undefined;
  const entries: ChangeEntry[] = [];
  for await (const line of lines) {
    let content: unknown;
    try {
      content = JSON.parse(line);
    } catch {
      throw new Problem("internal", "The list of changes is damaged");
    }
    if (!summary) {
      const first = ChangeSummary.safeParse(content);
      if (!first.success) {
        throw new Problem(
          "not_supported",
          "Another version of Freshboot made this list of changes",
        );
      }
      summary = first.data;
      continue;
    }
    // A newer host may know things that we don't.
    const entry = ChangeEntry.safeParse(content);
    if (entry.success && entries.length < MOST_ENTRIES) {
      entries.push(entry.data);
    }
  }
  if (!summary) throw new Problem("internal", "The list of changes is empty");
  return { summary, entries };
}

/** Only the first line, null when it is not one that we know. */
export function readSummary(file: string): ChangeSummary | null {
  const buffer = Buffer.alloc(64 * 1024);
  const handle = fs.openSync(file, "r");
  let size: number;
  try {
    size = fs.readSync(handle, buffer);
  } finally {
    fs.closeSync(handle);
  }
  try {
    const [line] = buffer.toString("utf8", 0, size).split("\n", 1);
    return ChangeSummary.parse(JSON.parse(line ?? ""));
  } catch {
    return null;
  }
}

export function readChanges(file: string): Promise<ChangeList> {
  const known = lists.get(file);
  const list = known ?? read(file);
  lists.delete(file);
  lists.set(file, list);
  list.catch(() => lists.delete(file));
  for (const old of [...lists.keys()].slice(0, -KEEP)) lists.delete(old);
  return list;
}

const GUID =
  /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|\b[0-9a-f]{32}\b/gi;

/**
 * Makes names the same in two versions of an app: the number of the version is
 * in many folders and names, and some ids are new each time.
 */
export function sameNames({ entries }: ChangeList, version: string | null) {
  const versions = new Set(
    [
      version,
      ...entries
        .filter(({ section, hidden }) => section === "programs" && !hidden)
        .map(({ value }) => value),
    ]
      // 7 would be part of other numbers.
      .filter((one): one is string => /\d[.]\d/.test(one ?? ""))
      // Packages of Linux say more, like 1:2.3.4-1.
      .flatMap((one) => [one, one.replace(/^\d+:/, "").replace(/-[^-]*$/, "")]),
  );
  const longest = [...versions].sort((a, b) => b.length - a.length);
  return (text: string) => {
    let name = text;
    for (const one of longest) name = name.replaceAll(one, "<version>");
    return name.replaceAll(GUID, "<id>");
  };
}

type Naming = ReturnType<typeof sameNames>;

const fields = ["value", "start", "account", "size"] as const;

/** What one list has and the other has not, or has different. */
export function compareLists(
  ours: { entries: ChangeEntry[]; naming: Naming },
  theirs: { entries: ChangeEntry[]; naming: Naming },
): ComparedEntry[] {
  const key = (naming: Naming, { section, name, title }: ChangeEntry) =>
    [section, naming(name), section === "handlers" ? title : ""].join("\n");
  const before = new Map(
    theirs.entries.map((entry) => [key(theirs.naming, entry), entry]),
  );
  const found: ComparedEntry[] = [];
  for (const entry of ours.entries) {
    const id = key(ours.naming, entry);
    const other = before.get(id);
    before.delete(id);
    if (!other) found.push({ ...entry, compared: "new" });
    else if (
      entry.change !== other.change ||
      fields.some((field) => {
        const [now, was] = [entry[field], other[field]];
        return typeof now === "string" && typeof was === "string"
          ? ours.naming(now) !== theirs.naming(was)
          : now !== was;
      })
    ) {
      found.push({ ...entry, compared: "different", other });
    }
  }
  for (const entry of before.values()) {
    found.push({ ...entry, compared: "gone" });
  }
  return found;
}

type Filter = Omit<ChangeFilter, "against">;

/** Whether an entry fits everything but the section. */
function fits(filter: Filter) {
  const words = (filter.q ?? "").toLowerCase().split(/\s+/).filter(Boolean);
  return (entry: ComparedEntry) =>
    (!filter.compared || entry.compared === filter.compared) &&
    (filter.hidden || entry.hidden === undefined) &&
    (!filter.change || entry.change === filter.change) &&
    (!filter.mark || (entry.marks?.includes(filter.mark) ?? false)) &&
    (filter.personal === undefined ||
      (entry.personal ?? false) === filter.personal) &&
    words.every((word) =>
      [entry.name, entry.title, entry.value, entry.by].some((text) =>
        text?.toLowerCase().includes(word),
      ),
    );
}

export function pageOf(
  summary: ChangeSummary,
  entries: ComparedEntry[],
  filter: Filter & { after: number; limit: number },
): ChangePage {
  const all = entries.filter(fits(filter));
  const sections: ChangePage["sections"] = {};
  for (const { section } of all) {
    sections[section] = (sections[section] ?? 0) + 1;
  }
  const wanted = filter.section
    ? all.filter(({ section }) => section === filter.section)
    : all;
  return {
    summary,
    entries: wanted.slice(filter.after, filter.after + filter.limit),
    count: wanted.length,
    sections,
  };
}

const MOST_IN_FOLDER = 500;

/** One level of the tree of files and folders that changed. */
export function treeOf(
  entries: ComparedEntry[],
  filter: Omit<Filter, "section" | "q">,
  path = "",
): ChangeTree {
  const fit = fits(filter);
  const inTree: ChangeSection[] = ["files", "folders"];
  const all = entries.filter(
    (entry) =>
      inTree.includes(entry.section) && fit(entry) && isBelow(entry.name, path),
  );
  const files: ComparedEntry[] = [];
  const below = new Map<string, ComparedEntry[]>();
  for (const entry of all) {
    const end = nextFolder(entry.name, path);
    if (end === null) {
      if (entry.section === "files") {
        files.push(entry);
        continue;
      }
      // The folder itself, maybe with nothing in it.
      const list = below.get(entry.name) ?? [];
      below.set(entry.name, [entry, ...list]);
      continue;
    }
    const folder = entry.name.slice(0, end);
    const list = below.get(folder);
    if (list) list.push(entry);
    else below.set(folder, [entry]);
  }
  const folders = [...below].map(([first, inside]): ChangeFolder => {
    let folder = first;
    for (;;) {
      const next = new Set(
        inside
          .filter(({ name }) => name !== folder)
          .map(({ name, section }) => {
            const end = nextFolder(name, folder);
            if (end !== null) return name.slice(0, end);
            return section === "folders" ? name : null;
          }),
      );
      const [only] = next;
      if (next.size !== 1 || !only) break;
      folder = only;
    }
    const counts = { added: 0, changed: 0, removed: 0 };
    let bytes = 0;
    for (const { section, change, size } of inside) {
      if (section !== "files") continue;
      counts[change] += 1;
      if (change !== "removed") bytes += size ?? 0;
    }
    const start = path === "" ? 0 : path.length + (/[\\/]$/.test(path) ? 0 : 1);
    return { path: folder, name: folder.slice(start), files: counts, bytes };
  });
  return {
    folders,
    files: files.slice(0, MOST_IN_FOLDER),
    more: files.length > MOST_IN_FOLDER,
  };
}

/** A backslash can be part of a name on Linux. */
const separatorOf = (name: string) => (name.startsWith("/") ? "/" : "\\");

function isBelow(name: string, folder: string): boolean {
  return folder === "" || name.startsWith(`${folder}${separatorOf(name)}`);
}

/** Where the name of the next folder ends, or null for what is right in it. */
function nextFolder(name: string, folder: string): number | null {
  const start =
    folder === "" ? (name.startsWith("/") ? 1 : 0) : folder.length + 1;
  const end = name.indexOf(separatorOf(name), start);
  return end < 0 ? null : end;
}

const columns = [
  "section",
  "change",
  "name",
  "title",
  "size",
  "wasSize",
  "value",
  "was",
  "start",
  "account",
  "by",
  "personal",
  "marks",
  "permissions",
  "hidden",
] as const satisfies (keyof ChangeEntry)[];

function cell(value: ChangeEntry[keyof ChangeEntry]): string {
  if (value === undefined) return "";
  if (typeof value === "number") return `${value}`;
  let text = Array.isArray(value) ? value.join(" ") : `${value}`;
  // A spreadsheet would run it as a formula.
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

export function* asCsv(entries: ChangeEntry[]): Generator<string> {
  yield `${columns.join(",")}\r\n`;
  for (const entry of entries) {
    yield `${columns.map((column) => cell(entry[column])).join(",")}\r\n`;
  }
}

export function* asJson({ summary, entries }: ChangeList): Generator<string> {
  yield `{"summary":${JSON.stringify(summary)},"entries":[\n`;
  for (const [index, entry] of entries.entries()) {
    yield `${index ? ",\n" : ""}${JSON.stringify(entry)}`;
  }
  yield "\n]}\n";
}
