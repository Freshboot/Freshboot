import { z } from "zod";
import { AppUpload, NewAppUpload } from "../../../types/apps.ts";
import { Id } from "../../../types/common.ts";
import { FileName } from "../../../types/host-protocol.ts";
import { Upload } from "../../../types/tests.ts";
import { userOf } from "../../auth/caller.ts";
import { Problem } from "../../http/errors.ts";
import { defineRoute, type Route } from "../../http/route.ts";
import type { Services } from "../../services.ts";

const BINARY = "application/octet-stream";

export function fileRoutes(services: Services): Route[] {
  const { appUploads, hostFiles, uploads } = services;
  return [
    defineRoute({
      method: "POST",
      path: "/api/v1/iso-uploads",
      example: { body: { name: "windows.iso", size: 6442450944 } },
      tag: "Systems",
      summary: "Starts the upload of a Windows ISO",
      description:
        "Send the file in pieces with PUT /api/v1/app-uploads/{id}, then finish it with POST /api/v1/iso-uploads/{id}.",
      body: NewAppUpload.refine(
        ({ name }) => name.toLowerCase().endsWith(".iso"),
        "The file has to be an .iso file",
      ),
      heavy: true,
      response: AppUpload,
      handle: ({ caller, body }) =>
        appUploads.create(userOf(caller).id, body.name, body.size, true),
    }),
    defineRoute({
      method: "POST",
      path: "/api/v1/iso-uploads/:id",
      tag: "Systems",
      summary: "Finishes the upload of a Windows ISO",
      description:
        "Give the id of the answer as source.upload when you build Windows. The file is deleted after some hours.",
      params: z.object({ id: Id }),
      heavy: true,
      response: Upload,
      handle: async ({ caller, params }) => {
        const { id } = userOf(caller);
        const file = appUploads.complete(params.id, id, true);
        const upload = await uploads.adopt(id, file);
        appUploads.drop(params.id);
        return upload;
      },
    }),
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
