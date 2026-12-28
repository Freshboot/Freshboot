/** Everything of a test, or all its screenshots, as one zip. */
import fs from "node:fs";
import readline from "node:readline";
import { LogEntry } from "../../types/host-protocol.ts";
import type { KeptFile, Test, TimelineEntry } from "../../types/tests.ts";
import { visible } from "../../types/text.ts";
import type { Connections } from "../machines/connections.ts";
import type { Records } from "../machines/records.ts";
import type { MachineRow } from "../machines/tables.ts";
import type { Artifacts } from "./artifacts.ts";
import { asCsv, readChanges, readSummary } from "./changes.ts";
import { report, time, type ReportMachine } from "./report.ts";
import type { ZipEntry } from "./zip.ts";

/** A name that is fine on every computer. */
export const slug = (name: string) =>
  name
    .replaceAll(/[^A-Za-z0-9._-]+/g, "-")
    .replaceAll(/^[-.]+|[-.]+$/g, "")
    .slice(0, 60) || "test";

/** One line of a log file as a person reads it. */
function readable(line: string): string {
  let entry;
  try {
    entry = LogEntry.parse(JSON.parse(line));
  } catch {
    return visible(line);
  }
  const { at, level, source, text } = entry;
  return visible(
    [at ? time(at) : "", level.padEnd(7), source, text].join("  "),
  );
}

async function* asText(file: string): AsyncGenerator<Buffer> {
  const lines = readline.createInterface({
    input: fs.createReadStream(file),
    crlfDelay: Infinity,
  });
  for await (const line of lines) yield Buffer.from(`${readable(line)}\n`);
}

async function* asTable(file: string): AsyncGenerator<Buffer> {
  const { entries } = await readChanges(file);
  for (const row of asCsv(entries)) yield Buffer.from(row);
}

/** The first `size` bytes, a running recording gets longer. */
function fileEntry(name: string, file: string, size: number): ZipEntry {
  return {
    name,
    content: () =>
      size === 0 ? [] : fs.createReadStream(file, { start: 0, end: size - 1 }),
  };
}

const textEntry = (name: string, text: string): ZipEntry => ({
  name,
  content: () => [Buffer.from(text)],
});

function wholeTimeline(records: Records, testId: string): TimelineEntry[] {
  const all: TimelineEntry[] = [];
  let cursor: string | undefined;
  do {
    const page = records.timeline(testId, { limit: 200, cursor });
    all.push(...page.items);
    cursor = page.next ?? undefined;
  } while (cursor);
  return all;
}

const noSites = { sites: [], dropped: 0, separated: false };

const endings: Record<KeptFile["kind"], [string, string]> = {
  screenshot: ["screenshots/", "png"],
  recording: ["recording-", "mp4"],
  log: ["log-", "jsonl"],
  changes: ["changes-", "jsonl"],
};

/** Every connection of a machine, one on a line. */
function connectionLines(
  name: string,
  connections: Connections,
  row: MachineRow,
): ZipEntry {
  return {
    name,
    content: () =>
      connections
        .list(row)
        .connections.map((one) => Buffer.from(`${JSON.stringify(one)}\n`)),
  };
}

/** What goes into the zip of a test. */
export function bundle(
  test: Test,
  parts: {
    records: Records;
    artifacts: Artifacts;
    connections: Connections;
  },
  { onlyScreenshots = false } = {},
): ZipEntry[] {
  const files = parts.artifacts
    .filesOf(test.id)
    .filter(
      ({ kept, path }) =>
        fs.existsSync(path) && (!onlyScreenshots || kept.kind === "screenshot"),
    );
  const timeline = onlyScreenshots ? [] : wholeTimeline(parts.records, test.id);
  const entries: ZipEntry[] = [];
  const machines: ReportMachine[] = test.machines.map((machine, index) => {
    const folder = `${index + 1}-${slug(machine.system.name)}`;
    const counts = new Map<string, number>();
    const listed = files
      .filter(({ kept }) => kept.machine === machine.id)
      .map(({ kept, path }) => {
        const number = (counts.get(kept.kind) ?? 0) + 1;
        counts.set(kept.kind, number);
        const [start, ending] = endings[kept.kind];
        const why = kept.copyOf ? "edited" : (kept.moment ?? "by-hand");
        const stem =
          kept.kind === "screenshot" || kept.kind === "changes"
            ? `${folder}/${start}${number}-${why}`
            : `${folder}/${start}${number}`;
        const name = `${stem}.${ending}`;
        const size =
          kept.state === "recording" ? fs.statSync(path).size : kept.size;
        entries.push(fileEntry(name, path, size));
        const changes = kept.kind === "changes" ? readSummary(path) : null;
        if (changes) {
          const table = `${stem}.csv`;
          entries.push({ name: table, content: () => asTable(path) });
          return { kept, name, table, changes };
        }
        if (kept.kind !== "log" || onlyScreenshots) return { kept, name };
        const text = `${stem}.txt`;
        entries.push({ name: text, content: () => asText(path) });
        return { kept, name, text };
      });
    const row = onlyScreenshots ? undefined : parts.records.find(machine.id);
    const sites = row ? parts.connections.sites([row]) : noSites;
    let connections: string | undefined;
    if (row && sites.sites.length > 0) {
      connections = `${folder}/connections.jsonl`;
      entries.push(connectionLines(connections, parts.connections, row));
    }
    return {
      machine,
      files: listed,
      timeline: timeline.filter((entry) => entry.machine === machine.id),
      sites,
      connections,
    };
  });
  if (onlyScreenshots) return entries;
  return [
    textEntry("report.html", report(test, machines)),
    textEntry(
      "data.json",
      JSON.stringify(
        {
          test,
          timeline,
          files: machines.flatMap((m) => m.files),
          sites: machines.map(({ machine, sites }) => ({
            machine: machine.id,
            ...sites,
          })),
        },
        null,
        2,
      ),
    ),
    ...entries,
  ];
}
