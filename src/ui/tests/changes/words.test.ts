import type { TFunction } from "i18next";
import { expect, it } from "vitest";
import { firewallText, pathChange, sentences } from "@/changes/words";
import type { ChangeSummary } from "@/types/changes";

const t = ((key: string, { list, text, size, count }: Record<string, string>) =>
  [key.replace(/^changes\.(count\.)?/, ""), count, text, list, size]
    .filter(Boolean)
    .join(" ")) as unknown as TFunction;

const none = { added: 0, changed: 0, removed: 0 };
const summary = {
  sections: {
    files: { added: 214, changed: 2, removed: 0 },
    services: { ...none, added: 1 },
    handlers: { ...none, added: 3 },
  },
  addedBytes: 1024,
  removedBytes: 0,
} as unknown as ChangeSummary;

it("says in words what an app did", () => {
  expect(sentences(t, summary, [".demo", "demo:"], false)).toEqual([
    "adds withSize files 214 1 kB and services 1",
    "changes files 2",
    "opens .demo, demo:, and moreTypes 1",
  ]);
  expect(sentences(t, summary, [], true)[0]).toMatch(/^leaves /);
  expect(sentences(t, { ...summary, sections: {} }, [], false)).toEqual([]);
});

it("shows which folders came into PATH", () => {
  const entry = { section: "environment", change: "changed", name: "Path" };
  expect(
    pathChange({
      ...entry,
      value: "C:\\Windows;C:\\Demo",
      was: "C:\\Windows;C:\\Old",
    } as never),
  ).toEqual({ added: ["C:\\Demo"], removed: ["C:\\Old"] });
  expect(
    pathChange({ ...entry, value: "/bin:/opt/demo", was: "/bin" } as never),
  ).toEqual({ added: ["/opt/demo"], removed: [] });
});

it("reads a firewall rule of Windows", () => {
  const rule =
    "v2.33|Action=Allow|Active=TRUE|Dir=In|Protocol=6|LPort=8080|App=C:\\a.exe|";
  expect(firewallText(rule)).toBe("Allow | In | TCP | 8080 | C:\\a.exe");
  expect(firewallText("8080/tcp")).toBe("8080/tcp");
});
