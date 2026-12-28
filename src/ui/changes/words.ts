import type { TFunction } from "i18next";
import i18n from "i18next";
import { formatSize } from "@/lib/format";
import type {
  ChangeEntry,
  ChangeKind,
  ChangeSection,
  ChangeSummary,
} from "@/types/changes";

/** In the order of the first sentence. Folders are part of the files. */
const NAMED = [
  "files",
  "programs",
  "services",
  "drivers",
  "startup",
  "tasks",
  "environment",
  "firewall",
  "certificates",
  "extensions",
  "accounts",
  "settings",
] as const satisfies ChangeSection[];

/** An empty folder is also something, when there is nothing else. */
const sectionsOf = (summary: ChangeSummary) =>
  summary.sections.files ? NAMED : [...NAMED, "folders" as const];

const listed = (parts: string[]) =>
  new Intl.ListFormat(i18n.language, { type: "conjunction" }).format(parts);

/** What an app did, in a few sentences. Empty when it did nothing. */
export function sentences(
  t: TFunction,
  summary: ChangeSummary,
  /** What programs open that was added, like `.demo`. */
  opens: string[],
  /** It is what an uninstaller left. */
  left: boolean,
): string[] {
  const of = (kind: ChangeKind) => {
    const parts = sectionsOf(summary).flatMap((section) => {
      const count = summary.sections[section]?.[kind] ?? 0;
      if (count === 0) return [];
      const text = t(`changes.count.${section}`, { count });
      if (section !== "files" || kind === "changed") return [text];
      const bytes =
        kind === "added" ? summary.addedBytes : summary.removedBytes;
      return [t("changes.withSize", { text, size: formatSize(bytes) })];
    });
    return parts.length ? listed(parts) : null;
  };
  const [added, changed, removed] = [of("added"), of("changed"), of("removed")];
  const handlers = summary.sections.handlers?.added ?? 0;
  const more = handlers - opens.length;
  return [
    added && t(left ? "changes.leaves" : "changes.adds", { list: added }),
    changed && t("changes.changes", { list: changed }),
    removed && t("changes.removes", { list: removed }),
    opens.length > 0 &&
      t("changes.opens", {
        list: listed([
          ...opens,
          ...(more > 0 ? [t("changes.moreTypes", { count: more })] : []),
        ]),
      }),
  ].filter((text) => typeof text === "string");
}

const PROTOCOLS: Record<string, string> = { 6: "TCP", 17: "UDP" };

/** A firewall rule of Windows, shorter. Others stay as they are. */
export function firewallText(value: string): string {
  if (!/^v\d+\.\d+\|/.test(value)) return value;
  const rule = new Map(
    value.split("|").map((part) => {
      const at = part.indexOf("=");
      return [part.slice(0, at), part.slice(at + 1)];
    }),
  );
  const protocol = rule.get("Protocol");
  return [
    rule.get("Action"),
    rule.get("Dir"),
    protocol && (PROTOCOLS[protocol] ?? protocol),
    rule.get("LPort"),
    rule.get("App"),
  ]
    .filter(Boolean)
    .join(" | ");
}

/** What was added to and taken out of a list of folders, like PATH. */
export function pathChange({ value = "", was = "" }: ChangeEntry) {
  const separator = /;|\\/.test(value + was) ? ";" : ":";
  const parts = (text: string) => text.split(separator).filter(Boolean);
  const [now, before] = [parts(value), parts(was)];
  return {
    added: now.filter((one) => !before.includes(one)),
    removed: before.filter((one) => !now.includes(one)),
  };
}
