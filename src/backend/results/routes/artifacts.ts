import type { Response } from "express";
import { z } from "zod";
import { Id } from "../../../types/common.ts";
import type { KeptFile } from "../../../types/tests.ts";
import { can } from "../../auth/permissions.ts";
import { Problem } from "../../http/errors.ts";
import { defineRoute, type Route } from "../../http/route.ts";
import type { Services } from "../../services.ts";

export function sendArtifact(
  res: Response,
  { kept, path }: { kept: KeptFile; path: string },
): void {
  // Its name is from the machine, so it does not decide the type.
  res.attachment(kept.name);
  // And opened by itself it could run nothing.
  res.set("Content-Security-Policy", "default-src 'none'; sandbox");
  res.sendFile(path, {
    dotfiles: "allow",
    headers: { "Content-Type": kept.type },
  });
}

export function artifactRoutes({ artifacts, records }: Services): Route[] {
  return [
    defineRoute({
      method: "GET",
      path: "/api/v1/artifacts/:id",
      tag: "Tests",
      summary: "The content of a screenshot, a recording or a log",
      params: z.object({ id: Id }),
      raw: "application/octet-stream",
      handle: ({ params, caller, res }) => {
        const found = artifacts.find(params.id);
        const test = found && records.findTest(found.testId);
        if (!test || !can(caller, "see", test)) {
          throw new Problem("not_found", "There is no such file");
        }
        sendArtifact(res, found);
      },
    }),
    defineRoute({
      method: "DELETE",
      path: "/api/v1/artifacts/:id",
      tag: "Tests",
      summary: "Deletes a log file",
      description:
        "Only logs can go one at a time, like the pieces that `freshboot logs -f` collects. Everything else stays until its test is deleted.",
      params: z.object({ id: Id }),
      handle: ({ params, caller }) => {
        const found = artifacts.find(params.id);
        const test = found && records.findTest(found.testId);
        if (!test || !can(caller, "change", test)) {
          throw new Problem("not_found", "There is no such file");
        }
        const { kind, state } = found.kept;
        if (kind !== "log" || state !== "complete") {
          throw new Problem("conflict", "Only a finished log can be deleted");
        }
        artifacts.drop(params.id);
      },
    }),
  ];
}
