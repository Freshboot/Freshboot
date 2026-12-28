import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import {
  ChangePage,
  ChangeTree,
  type ChangeEntry,
  type ChangeSummary,
} from "../../../types/changes.ts";
import type { KeptFile } from "../../../types/tests.ts";
import {
  asCsv,
  compareLists,
  readChanges,
  readSummary,
  sameNames,
  treeOf,
} from "../../results/changes.ts";
import { person, playHost } from "../lib/machines.ts";
import { testServer } from "../lib/server.ts";
import { openLink } from "../lib/shares.ts";

const summary: ChangeSummary = {
  format: "freshboot.changes",
  version: 1,
  system: "windows-11",
  family: "windows",
  at: "2026-12-28T10:00:00Z",
  tookMs: 9000,
  total: { added: 5, changed: 1, removed: 0 },
  sections: { files: { added: 4, changed: 0, removed: 0 } },
  addedBytes: 400,
  removedBytes: 0,
  marks: { starts_by_itself: 1 },
  personal: { added: 1, changed: 0, removed: 0 },
  hidden: { idle: 1 },
  truncated: false,
};

const file = (name: string, more: Partial<ChangeEntry> = {}): ChangeEntry => ({
  section: "files",
  change: "added",
  name,
  size: 100,
  ...more,
});

const folder = "C:\\Program Files\\Demo";
const entries: ChangeEntry[] = [
  { section: "programs", change: "added", name: "Demo", value: "1.2.3" },
  {
    section: "services",
    change: "added",
    name: "DemoUpdate",
    value: `${folder}\\update.exe`,
    marks: ["starts_by_itself"],
  },
  file(`${folder}\\demo.exe`),
  file(`${folder}\\lib\\a.dll`),
  file(`${folder}\\lib\\b.dll`),
  file("C:\\Users\\User\\AppData\\Roaming\\Demo\\a.json", { personal: true }),
  file("C:\\Windows\\log.etl", { change: "changed", hidden: "idle" }),
];

const asFile = (first: object, all: object[]) =>
  Buffer.from(
    [first, ...all].map((one) => `${JSON.stringify(one)}\n`).join(""),
  );

function onDisk(content: Buffer): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "freshboot-changes-"));
  onTestFinished(() => fs.rmSync(dir, { recursive: true }));
  const name = path.join(dir, "changes");
  fs.writeFileSync(name, content);
  return name;
}

describe("reading", () => {
  it("skips what it does not know and keeps the rest", async () => {
    const later = { section: "later", change: "added", name: "x" };
    const read = await readChanges(
      onDisk(asFile(summary, [later, ...entries])),
    );
    expect(read.entries).toEqual(entries);
    expect(read.summary).toEqual(summary);
  });

  it("says so when the format is a newer one", async () => {
    const name = onDisk(asFile({ ...summary, version: 2 }, entries));
    await expect(readChanges(name)).rejects.toMatchObject({
      code: "not_supported",
    });
    expect(readSummary(name)).toBeNull();
  });

  it("does not take a damaged or an empty one", async () => {
    await expect(readChanges(onDisk(Buffer.from("x")))).rejects.toThrow();
    await expect(readChanges(onDisk(Buffer.alloc(0)))).rejects.toThrow();
    expect(readSummary(onDisk(Buffer.alloc(0)))).toBeNull();
  });
});

describe("the tree", () => {
  it("joins folders that have nothing but one folder", () => {
    expect(treeOf(entries, { hidden: false })).toEqual({
      folders: [
        {
          path: "C:",
          name: "C:",
          files: { added: 4, changed: 0, removed: 0 },
          bytes: 400,
        },
      ],
      files: [],
      more: false,
    });
    const top = treeOf(entries, { hidden: false }, "C:");
    expect(top.folders.map(({ name }) => name)).toEqual([
      "Program Files\\Demo",
      "Users\\User\\AppData\\Roaming\\Demo",
    ]);
    const inside = treeOf(entries, { hidden: false }, folder);
    expect(inside.folders.map(({ name, bytes }) => [name, bytes])).toEqual([
      ["lib", 200],
    ]);
    expect(inside.files.map(({ name }) => name)).toEqual([
      `${folder}\\demo.exe`,
    ]);
  });

  it("knows Linux paths, empty folders and strange names", () => {
    const { folders } = treeOf(
      [
        file("/opt/demo/a\\b"),
        file("/opt/demo", { section: "folders" }),
        file("/var/empty", { section: "folders" }),
      ],
      { hidden: false },
    );
    expect(folders).toMatchObject([
      { path: "/opt/demo", files: { added: 1 } },
      { path: "/var/empty", files: { added: 0 } },
    ]);
    expect(
      treeOf([file("/opt/demo/a\\b")], { hidden: false }, "/opt/demo").files,
    ).toHaveLength(1);
  });
});

describe("two versions", () => {
  const side = (all: ChangeEntry[], version: string | null) => ({
    entries: all,
    naming: sameNames({ summary, entries: all }, version),
  });
  const program = (value: string): ChangeEntry => ({
    section: "programs",
    change: "added",
    name: "Demo",
    value,
  });

  it("finds what is new, gone and different", () => {
    const found = compareLists(
      side(
        [
          program("2.0.0"),
          file("/opt/demo-2.0.0/same"),
          file("/opt/demo-2.0.0/bigger", { size: 200 }),
          file("/opt/demo-2.0.0/new"),
        ],
        "2.0.0",
      ),
      side(
        [
          program("1.9.0"),
          file("/opt/demo-1.9.0/same"),
          file("/opt/demo-1.9.0/bigger"),
          file("/opt/demo-1.9.0/gone"),
        ],
        "1.9.0",
      ),
    );
    expect(found.map(({ name, compared }) => [name, compared])).toEqual([
      ["/opt/demo-2.0.0/bigger", "different"],
      ["/opt/demo-2.0.0/new", "new"],
      ["/opt/demo-1.9.0/gone", "gone"],
    ]);
    expect(found[0]?.other?.size).toBe(100);
  });

  it("does not take a short number for a version", () => {
    const naming = sameNames({ summary, entries: [] }, "7");
    expect(naming("/opt/77")).toBe("/opt/77");
  });
});

it("writes a table that a spreadsheet does not run", () => {
  const [, row] = asCsv([file('=HYPERLINK("x")', { by: "a,b" })]);
  expect(row).toContain(`files,added,"'=HYPERLINK(""x"")",`);
  expect(row).toContain('"a,b"');
});

async function start() {
  const server = await testServer();
  const host = playHost({
    answers: {
      "machine.changes": ({ machine }: { machine: string }) => ({
        artifact: host.keep(machine, "changes", asFile(summary, entries)),
        added: 5,
        changed: 1,
        removed: 0,
      }),
    },
  });
  await host.connect(server);
  const me = person(server);
  const test = await me.open();
  const machine = test.machines[0]?.id ?? "";
  await expect.poll(() => me.state(machine)).toBe("ready");
  const look = async (): Promise<KeptFile> => {
    const done = await me.must(`POST /machines/${machine}/changes?wait=20`);
    expect(done).toMatchObject({ kind: "changes", state: "done" });
    return done.result;
  };
  return { server, host, me, test, machine, look };
}

describe("the API", () => {
  it("lists what somebody asks for", async () => {
    const { me, look } = await start();
    const { id, kind } = await look();
    expect(kind).toBe("changes");
    const get = async (query: string) =>
      ChangePage.parse(await me.must(`GET /artifacts/${id}/changes?${query}`));
    const all = await get("");
    expect(all.summary).toEqual(summary);
    expect(all.count).toBe(6);
    expect(all.sections).toEqual({ programs: 1, services: 1, files: 4 });
    expect((await get("hidden=true")).count).toBe(7);
    expect((await get("section=files&limit=1&after=1")).entries).toEqual([
      entries[3],
    ]);
    expect((await get("personal=true")).entries).toEqual([entries[5]]);
    expect((await get("mark=starts_by_itself")).entries).toEqual([entries[1]]);
    expect((await get("q=LIB%20b.dll")).entries).toEqual([entries[4]]);
    // One that is the same has no difference.
    const other = await look();
    expect((await get(`against=${other.id}`)).entries).toEqual([]);
    const tree = await me.must(`GET /artifacts/${id}/changes/tree?path=C:`);
    expect(ChangeTree.parse(tree).folders).toHaveLength(2);
  });

  it("gives all of it as a file", async () => {
    const { server, look } = await start();
    const { id } = await look();
    const url = `${server.url}/api/v1/artifacts/${id}/changes/download`;
    const json = await fetch(url);
    expect(await json.json()).toEqual({ summary, entries });
    const csv = await fetch(`${url}?format=csv`);
    expect(csv.headers.get("content-type")).toContain("text/csv");
    expect(csv.headers.get("content-disposition")).toContain("changes.csv");
    expect((await csv.text()).split("\r\n")).toHaveLength(entries.length + 2);
  });

  it("only reads lists of changes, and only for who may see them", async () => {
    const { server, host, me, test, machine, look } = await start();
    const { id } = await look();
    host.keep(machine, "log", Buffer.from("{}\n"));
    const files = () => server.services.artifacts.ofTest(test.id);
    await expect.poll(() => files().length).toBe(2);
    const log = files().find(({ kind }) => kind === "log");
    const wrong = await me.ask(`GET /artifacts/${log?.id}/changes`);
    expect(wrong.status).toBe(400);
    expect((await me.ask("GET /artifacts/a_nope/changes")).status).toBe(404);
    expect(
      (await me.ask(`GET /artifacts/${id}/changes?against=a_nope`)).status,
    ).toBe(404);
  });

  it("shows them to a guest only when the link does", async () => {
    const { server, me, test, machine, look } = await start();
    const { id } = await look();
    const share = async (shows: string[]) => {
      const { link } = await me.must("POST /shares", {
        test: test.id,
        kind: "result",
        machine,
        shows,
      });
      return openLink(server, link);
    };
    const guest = await share(["changes"]);
    expect((await guest.of(`GET /artifacts/${id}/changes`)).body.count).toBe(6);
    expect((await guest.of(`GET /artifacts/${id}/changes/tree`)).status).toBe(
      200,
    );
    const other = await share(["screenshots"]);
    for (const part of ["", "/tree", "/download"]) {
      const { status } = await other.of(`GET /artifacts/${id}/changes${part}`);
      expect(status).toBe(404);
    }
  });
});
