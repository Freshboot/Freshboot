import { z } from "zod";
import { FileName } from "../../../types/host-protocol.ts";
import { Upload } from "../../../types/tests.ts";
import { userOf } from "../../auth/caller.ts";
import { Problem } from "../../http/errors.ts";
import { defineRoute, type Route } from "../../http/route.ts";
import type { Services } from "../../services.ts";

const BINARY = "application/octet-stream";

export function fileRoutes({ hostFiles, uploads }: Services): Route[] {
  return [
    defineRoute({
      method: "POST",
      path: "/api/v1/uploads",
      tag: "Files",
      summary: "Sends a file that you want to put on a machine",
      description:
        "The body is the file itself. Use the id to install it or to put it on machines. It is deleted after some hours.",
      query: z.object({ name: FileName }),
      rawBody: BINARY,
      heavy: true,
      response: Upload,
      handle: ({ caller, query, req }) => {
        if (!req.is(BINARY)) {
          throw new Problem(
            "bad_request",
            `The content type must be ${BINARY}`,
          );
        }
        const size = Number(req.get("Content-Length"));
        return uploads.receive(
          userOf(caller).id,
          query.name,
          req,
          Number.isFinite(size) ? size : undefined,
        );
      },
    }),
    defineRoute({
      method: "GET",
      path: "/host/v1/files/:token",
      tag: "For hosts",
      summary: "A file the server asked this host to put on a machine",
      params: z.object({ token: z.string().max(100) }),
      raw: BINARY,
      handle: ({ caller, params, res }) => {
        const file =
          caller.kind === "host" && hostFiles.find(caller.hostId, params.token);
        if (!file) throw new Problem("not_found", "There is no such file");
        res.sendFile(file.path, {
          dotfiles: "allow",
          headers: { "Content-Type": BINARY },
        });
      },
    }),
  ];
}
