import { useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/button";
import { FileDirectoryIcon } from "@/components/icons";
import { FoldRow, Indent } from "@/components/fold-row";
import { formatSize } from "@/lib/format";
import {
  ChangePage,
  ChangeSection,
  ChangeTree,
  type ChangeFolder,
  type ComparedEntry,
} from "@/types/changes";
import { ChangeRow } from "./ChangeRow";
import { useMany } from "./use-many";

export interface Row {
  key: string;
  content: () => ReactNode;
}

const PAGE = 200;
/** Sections with more are closed at first. */
const FEW = 20;
/** These have their own group for what is in the profile of a person. */
const SPLIT: ChangeSection[] = ["files", "settings"];

const query = (params: Record<string, string | number | boolean | undefined>) =>
  new URLSearchParams(
    Object.entries(params)
      .filter(([, value]) => value !== undefined && value !== "")
      .map(([name, value]) => [name, String(value)]),
  ).toString();

const lastPart = (path: string) =>
  path.split(path.startsWith("/") ? "/" : "\\").at(-1) || path;

/**
 * The rows of a list of changes: sections that open, with a tree for files. With
 * words to search or a mark they are all in one list.
 */
export function useChangeRows(
  /** Where the list comes from. */
  base: string,
  filter: { q: string; mark: string | null; hidden: boolean },
): { rows: Row[]; ready: boolean; failed: boolean } {
  const { t } = useTranslation();
  /** What is not the way it starts. */
  const [toggled, setToggled] = useState<ReadonlySet<string>>(new Set());
  const [pages, setPages] = useState<Record<string, number>>({});
  const { hidden } = filter;
  const flat = filter.q !== "" || filter.mark !== null;
  const counted = (personal: boolean) =>
    `${base}?${query({ limit: 1, hidden, personal })}`;
  const wanted: string[] = flat ? [] : [counted(false), counted(true)];
  const wantedTrees: string[] = [];
  const lists = useMany(wanted, ChangePage);
  const trees = useMany(wantedTrees, ChangeTree);
  const rows: Row[] = [];
  let failed = false;

  const toggle = (id: string) =>
    setToggled((old) => {
      const next = new Set(old);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  const note = (key: string, text: string) =>
    rows.push({
      key,
      content: () => <p className="px-3 py-1 text-small text-fg-dim">{text}</p>,
    });
  const missing = (key: string, answer: object | null | undefined) => {
    if (answer) return false;
    note(key, t(answer === null ? "changes.notLoaded" : "common.loading"));
    if (answer === null) failed = true;
    return true;
  };

  /** Entries page by page, with a button for the next. */
  const list = (
    id: string,
    params: Parameters<typeof query>[0],
    onEntry?: (entry: ComparedEntry) => void,
  ) => {
    const open = pages[id] ?? 1;
    for (let page = 0; page < open; page += 1) {
      const path = `${base}?${query({ ...params, hidden, after: page * PAGE, limit: PAGE })}`;
      wanted.push(path);
      const got = lists.get(path);
      if (missing(`${id}:wait:${page}`, got)) return;
      got!.entries.forEach((entry, at) => {
        onEntry?.(entry);
        rows.push({
          key: `${id}:${page * PAGE + at}`,
          content: () => (
            <div className="flex min-w-0 gap-2 px-3">
              <Indent depth={flat ? 0 : 1} />
              <ChangeRow entry={entry} />
            </div>
          ),
        });
      });
      const left = got!.count - (page + 1) * PAGE;
      if (page === open - 1 && left > 0) {
        rows.push({
          key: `${id}:more`,
          content: () => (
            <div className="px-3 py-1">
              <Button
                onClick={() => setPages((old) => ({ ...old, [id]: open + 1 }))}
              >
                {t("changes.more", { count: left })}
              </Button>
            </div>
          ),
        });
      }
    }
  };

  const folder = (
    { path, name, files, bytes }: ChangeFolder,
    personal: boolean,
    depth: number,
  ) => {
    const id = `tree:${personal}:${path}`;
    const open = toggled.has(id);
    const count = files.added + files.changed + files.removed;
    rows.push({
      key: id,
      content: () => (
        <FoldRow
          open={open}
          depth={depth}
          onToggle={() => toggle(id)}
          end={[
            t("changes.count.files", { count }),
            ...(bytes ? [formatSize(bytes)] : []),
          ].join(" | ")}
        >
          <FileDirectoryIcon className="size-icon shrink-0 text-fg-dim" />
          <span className="min-w-0 flex-1 truncate" title={path}>
            {name}
          </span>
        </FoldRow>
      ),
    });
    if (open) tree(path, personal, depth + 1);
  };
  const tree = (path: string | undefined, personal: boolean, depth: number) => {
    const from = `${base}/tree?${query({ path, personal, hidden })}`;
    wantedTrees.push(from);
    const got = trees.get(from);
    if (missing(`wait:${from}`, got)) return;
    for (const one of got!.folders) folder(one, personal, depth);
    for (const [at, entry] of got!.files.entries()) {
      rows.push({
        key: `file:${personal}:${entry.name}:${at}`,
        content: () => (
          <div className="flex min-w-0 gap-2 px-3">
            <Indent depth={depth + 1} />
            <ChangeRow entry={entry} name={lastPart(entry.name)} />
          </div>
        ),
      });
    }
    if (got!.more) note(`more:${from}`, t("changes.moreFiles"));
  };

  if (flat) {
    let last: ChangeSection | null = null;
    list("found", { q: filter.q, mark: filter.mark ?? undefined }, (entry) => {
      if (entry.section === last) return;
      const { section } = entry;
      last = section;
      rows.push({
        key: `head:${section}`,
        content: () => (
          <h3 className="px-3 pt-2 font-strong">
            {t(`changes.section.${section}`)}
          </h3>
        ),
      });
    });
    return { rows, ready: true, failed };
  }

  const [ours, theirs] = [lists.get(counted(false)), lists.get(counted(true))];
  if (ours === null || theirs === null) {
    return { rows, ready: true, failed: true };
  }
  if (!ours || !theirs) return { rows, ready: false, failed };
  const group = (section: ChangeSection, personal: boolean) => {
    const from = personal ? theirs : ours;
    // Folders are in the tree of the files.
    if (section === "folders") return;
    let count = from.sections[section] ?? 0;
    if (section === "files" && !count) count = from.sections.folders ?? 0;
    const split = SPLIT.includes(section);
    if (!split) count += personal ? 0 : (theirs.sections[section] ?? 0);
    if (count === 0 || (personal && !split)) return;
    const id = `${section}:${personal}`;
    const starts = !split && count <= FEW;
    const open = toggled.has(id) !== starts;
    rows.push({
      key: id,
      content: () => (
        <FoldRow open={open} onToggle={() => toggle(id)} end={String(count)}>
          <span className="min-w-0 flex-1 truncate font-strong">
            {t(
              personal
                ? `changes.personal.${section as "files" | "settings"}`
                : `changes.section.${section}`,
            )}
          </span>
        </FoldRow>
      ),
    });
    if (!open) return;
    if (section === "files") tree(undefined, personal, 1);
    else list(id, { section, personal: split ? personal : undefined });
  };
  for (const section of ChangeSection.options) group(section, false);
  for (const section of SPLIT) group(section, true);
  return { rows, ready: true, failed };
}
