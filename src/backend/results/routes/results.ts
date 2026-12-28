import fs from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { z } from "zod";
import { Id } from "../../../types/common.ts";
import {
  KeptFile,
  Machine,
  NewMark,
  NewNote,
  Test,
} from "../../../types/tests.ts";
import { ResultOptions } from "../../../types/results.ts";
import { userOf } from "../../auth/caller.ts";
import { can, type Caller } from "../../auth/permissions.ts";
import { Problem } from "../../http/errors.ts";
import { defineRoute, type Route } from "../../http/route.ts";
import type { Services } from "../../services.ts";
import { cutClip } from "../clip.ts";
import { bundle, slug } from "../download.ts";
import { zip } from "../zip.ts";

const PNG = "image/png";
/** The largest edited screenshot. */
const MAX_COPY = 20 * 1024 * 1024;
/** And the most pixels it has on a side. */
const MAX_SIDE = 8192;
/** A clip is at most this long. */
const MAX_CLIP_SECONDS = 3600;

const params = z.object({ id: Id });
const tag = "Results";

/** The bytes of a PNG, checked as far as a picture needs to be to be kept. */
async function readPng(body: AsyncIterable<Buffer>): Promise<Buffer> {
  const parts: Buffer[] = [];
  let size = 0;
  for await (const part of body) {
    size += part.length;
    if (size > MAX_COPY) {
      throw new Problem("too_large", "The picture is too large");
    }
    parts.push(part);
  }
  const content = Buffer.concat(parts);
  const start = "89504e470d0a1a0a0000000d49484452";
  const fits =
    content.length > 45 &&
    content.toString("hex", 0, 16) === start &&
    [16, 20].every((at) => {
      const side = content.readUInt32BE(at);
      return side >= 1 && side <= MAX_SIDE;
    });
  if (!fits) throw new Problem("bad_request", "This is not a PNG picture");
  return content;
}

export function resultRoutes(services: Services): Route[] {
  const {
    artifacts,
    audit,
    connections,
    config,
    dirs,
    machines,
    records,
    settings,
    tests,
  } = services;

  /** A file of a test the caller may see, or change. */
  const fileFor = (id: string, caller: Caller, action: "see" | "change") => {
    const found = artifacts.find(id);
    const test = found && records.findTest(found.testId);
    if (!test || !can(caller, "see", test)) {
      throw new Problem("not_found", "There is no such file");
    }
    if (!can(caller, action, test)) {
      throw new Problem("forbidden", "This test belongs to someone else");
    }
    return found;
  };
  const kept = ({ verdict, comment }: NewMark, byId: string) =>
    verdict === "unchecked" && !comment
      ? null
      : { verdict, comment, byId, at: new Date().toISOString() };

  return [
    defineRoute({
      method: "GET",
      path: "/api/v1/result-options",
      tag,
      summary: "Whether this server records, and how long results stay",
      response: ResultOptions,
      handle: () => ({
        record: settings.get("results.record"),
        keepDays: settings.get("results.keepDays"),
        maxStorageGb: settings.get("results.maxStorageGb"),
      }),
    }),
    defineRoute({
      method: "PUT",
      path: "/api/v1/tests/:id/mark",
      tag,
      summary: "Says how a test went",
      description:
        "Only people set it. Send unchecked without a comment to take it back.",
      params,
      body: NewMark,
      response: Test,
      handle: ({ params, body, caller }) => {
        const row = tests.get(params.id, caller, "change");
        return tests.view(tests.mark(row, kept(body, userOf(caller).id)));
      },
    }),
    defineRoute({
      method: "PUT",
      path: "/api/v1/machines/:id/mark",
      tag,
      summary: "Says how a machine of a test went",
      params,
      body: NewMark,
      response: Machine,
      handle: ({ params, body, caller }) => {
        const row = records.get(params.id, caller, "change");
        const mark = kept(body, userOf(caller).id);
        return records.view(records.update(row, { mark }));
      },
    }),
    defineRoute({
      method: "POST",
      path: "/api/v1/machines/:id/notes",
      tag,
      summary: "Writes a note into the timeline of a machine",
      params,
      body: NewNote,
      handle: ({ params, body, caller }) => {
        const row = records.get(params.id, caller, "change");
        records.note(row, {
          what: "note",
          at: new Date().toISOString(),
          message: body.text,
          byId: userOf(caller).id,
        });
      },
    }),
    defineRoute({
      method: "POST",
      path: "/api/v1/machines/:id/record",
      tag,
      summary: "Starts or stops recording the screen of a machine",
      params,
      body: z.strictObject({ on: z.boolean() }),
      heavy: true,
      handle: async ({ params, body, caller }) => {
        const row = records.get(params.id, caller, "change");
        await machines.record(row, body.on);
      },
    }),
    defineRoute({
      method: "GET",
      path: "/api/v1/artifacts/:id/clip",
      tag,
      summary: "A part of a recording as an MP4 of its own",
      params,
      query: z.object({
        /** Seconds from the start of the recording. */
        from: z.coerce.number().min(0).max(1_000_000),
        to: z.coerce.number().positive().max(1_000_000),
      }),
      raw: "video/mp4",
      heavy: true,
      handle: async ({ params, query, caller, res }) => {
        const { kept, path: file } = fileFor(params.id, caller, "see");
        const { from, to } = query;
        if (kept.kind !== "recording") {
          throw new Problem("bad_request", "Only recordings can be cut");
        }
        if (to <= from || to - from > MAX_CLIP_SECONDS) {
          throw new Problem(
            "bad_request",
            "A clip ends after it starts and is at most an hour long",
          );
        }
        const folder = await fs.promises.mkdtemp(
          path.join(dirs.results, ".clip-"),
        );
        try {
          const clip = path.join(folder, "clip.mp4");
          await cutClip(config.ffmpeg ?? "ffmpeg", file, clip, from, to);
          res.attachment("clip.mp4");
          await new Promise<void>((resolve) => {
            res.sendFile(
              clip,
              { dotfiles: "allow", headers: { "Content-Type": "video/mp4" } },
              () => resolve(),
            );
          });
        } finally {
          await fs.promises.rm(folder, { recursive: true, force: true });
        }
      },
    }),
    defineRoute({
      method: "POST",
      path: "/api/v1/artifacts/:id/copies",
      tag,
      summary: "Keeps an edited copy of a screenshot",
      description: "The body is the PNG. The screenshot itself stays as it is.",
      params,
      rawBody: PNG,
      response: KeptFile,
      heavy: true,
      handle: async ({ params, caller, req }) => {
        const found = fileFor(params.id, caller, "change");
        if (found.kept.kind !== "screenshot") {
          throw new Problem("bad_request", "Only screenshots can be edited");
        }
        if (!req.is(PNG)) {
          throw new Problem("bad_request", `The content type must be ${PNG}`);
        }
        const content = await readPng(req);
        return artifacts.addCopy(
          found.kept,
          found.testId,
          content,
          userOf(caller).id,
        );
      },
    }),
    defineRoute({
      method: "GET",
      path: "/api/v1/tests/:id/download",
      tag,
      summary:
        "Everything of a test as a zip with a report that needs no server",
      params,
      query: z.object({ only: z.enum(["screenshots"]).optional() }),
      raw: "application/zip",
      heavy: true,
      handle: async ({ params, query, caller, client, res }) => {
        const test = tests.view(tests.get(params.id, caller, "see"));
        const only = query.only === "screenshots";
        const entries = bundle(
          test,
          { records, artifacts, connections },
          { onlyScreenshots: only },
        );
        audit.write(
          { caller, client },
          {
            action: "test.downloaded",
            target: { type: "test", id: test.id, name: test.name },
          },
        );
        res.attachment(`${slug(test.name)}${only ? "-screenshots" : ""}.zip`);
        // A break in the middle leaves a file that does not open, which is all
        // there is to say then.
        await pipeline(Readable.from(zip(entries)), res).catch(() => {});
      },
    }),
  ];
}
