import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { Response } from "express";
import { z } from "zod";
import {
  ChangePage,
  ChangePageQuery,
  ChangeTree,
  ChangeTreeQuery,
  type ComparedEntry,
} from "../../../types/changes.ts";
import { Id } from "../../../types/common.ts";
import type { KeptFile } from "../../../types/tests.ts";
import { can, type Caller } from "../../auth/permissions.ts";
import { Problem } from "../../http/errors.ts";
import { defineRoute, type Route } from "../../http/route.ts";
import type { Services } from "../../services.ts";
import {
  asCsv,
  asJson,
  compareLists,
  pageOf,
  readChanges,
  sameNames,
  treeOf,
} from "../changes.ts";

const params = z.object({ id: Id });
const tag = "Results";

interface Found {
  kept: KeptFile;
  path: string;
}

function listOf({ kept, path }: Found) {
  if (kept.kind !== "changes") {
    throw new Problem("bad_request", "This file is not a list of changes");
  }
  return readChanges(path);
}

export const ChangeDownload = z.object({
  format: z.enum(["json", "csv"]).default("json"),
});

export async function changePage(
  found: Found,
  query: z.output<typeof ChangePageQuery>,
): Promise<ChangePage> {
  const { summary, entries } = await listOf(found);
  return pageOf(summary, entries, query);
}

export async function changeTree(
  found: Found,
  query: z.output<typeof ChangeTreeQuery>,
): Promise<ChangeTree> {
  const { entries } = await listOf(found);
  return treeOf(entries, query, query.path);
}

export async function sendChanges(
  res: Response,
  found: Found,
  format: "json" | "csv",
): Promise<void> {
  const list = await listOf(found);
  res.attachment(`changes.${format}`);
  res.type(format === "csv" ? "text/csv" : "application/json");
  const parts = format === "csv" ? asCsv(list.entries) : asJson(list);
  await pipeline(Readable.from(parts), res);
}

/** What an app added, changed and removed on a machine. */
export function changeRoutes({ artifacts, records }: Services): Route[] {
  const find = (id: string, caller: Caller) => {
    const found = artifacts.find(id);
    const test = found && records.findTest(found.testId);
    if (!test || !can(caller, "see", test)) {
      throw new Problem("not_found", "There is no such file");
    }
    return found;
  };
  /** The difference to another list, like the one of an earlier version. */
  const against = async (
    found: Found,
    other: Found,
  ): Promise<ComparedEntry[]> => {
    const side = async (one: Found) => {
      const list = await listOf(one);
      const version =
        records.find(one.kept.machine)?.about?.app?.version ?? null;
      const entries = list.entries.filter(({ hidden }) => !hidden);
      return { entries, naming: sameNames(list, version) };
    };
    return compareLists(await side(found), await side(other));
  };

  return [
    defineRoute({
      method: "GET",
      path: "/api/v1/artifacts/:id/changes",
      tag,
      summary: "What an app added, changed and removed on a machine",
      description:
        "For a file of the kind changes. With `against` it only gives what is different from another list, like the one of an earlier version. It is information and no virus check.",
      params,
      query: ChangePageQuery,
      response: ChangePage,
      handle: async ({ params, query, caller }) => {
        const found = find(params.id, caller);
        if (!query.against) return changePage(found, query);
        const other = find(query.against, caller);
        const { summary } = await listOf(found);
        return pageOf(summary, await against(found, other), query);
      },
    }),
    defineRoute({
      method: "GET",
      path: "/api/v1/artifacts/:id/changes/tree",
      tag,
      summary: "The files and folders that changed, one level of the tree",
      params,
      query: ChangeTreeQuery,
      response: ChangeTree,
      handle: async ({ params, query, caller }) => {
        const found = find(params.id, caller);
        if (!query.against) return changeTree(found, query);
        const other = find(query.against, caller);
        return treeOf(await against(found, other), query, query.path);
      },
    }),
    defineRoute({
      method: "GET",
      path: "/api/v1/artifacts/:id/changes/download",
      tag,
      summary: "All changes as one JSON or CSV file, with the hidden ones",
      params,
      query: ChangeDownload,
      raw: "application/octet-stream",
      handle: ({ params, query, caller, res }) =>
        sendChanges(res, find(params.id, caller), query.format),
    }),
  ];
}
