import { z } from "zod";
import { PageQuery, pageOf } from "../../../types/api.ts";
import { Id } from "../../../types/common.ts";
import {
  AcceptedLicense,
  HostFile,
  ProductKey,
  SourceKind,
  SystemId,
  SystemLog,
} from "../../../types/systems.ts";
import { FileName } from "../../../types/host-protocol.ts";
import { SystemOffer } from "../../../types/tests.ts";
import type { AuditAction } from "../../../types/audit.ts";
import type { Actor } from "../../audit/audit.ts";
import { userOf } from "../../auth/caller.ts";
import { Problem } from "../../http/errors.ts";
import { pageOfList } from "../../http/paging.ts";
import { defineRoute, type Route } from "../../http/route.ts";
import type { Services } from "../../services.ts";
import type { RemoteHost } from "../remote-host.ts";

/** How long uploads are kept. */
const UPLOAD_MS = 6 * 60 * 60_000;

const BuildSource = z
  .object({
    kind: SourceKind,
    /** For "file": a file in the folder "iso" of the data folder of the host. */
    name: FileName.optional(),
    /** For "file": the ID of an upload. */
    upload: Id.optional(),
    /** Your own license key, if you have one. It is only used for this build. */
    key: ProductKey.optional(),
  })
  .refine(
    ({ kind, name, upload }) =>
      kind === "file"
        ? (name === undefined) !== (upload === undefined)
        : name === undefined && upload === undefined,
    "A file needs either a name or an upload",
  )
  .refine(
    ({ kind, key }) => kind !== "evaluation" || key === undefined,
    "The evaluation has no key",
  );

const onHost = z.object({ id: Id, system: SystemId });

export function systemRoutes(services: Services): Route[] {
  const { audit, hostFiles, hosts, licenses, systems, uploads } = services;
  const find = ({ id, system: wanted }: z.infer<typeof onHost>) => {
    const host = hosts.get(id);
    const system = host.toJSON().systems.find((one) => one.id === wanted);
    if (!system) {
      throw new Problem("not_found", "This host does not know this system");
    }
    return { host, system };
  };
  const write = (
    actor: Actor,
    action: AuditAction,
    host: RemoteHost,
    { id, name }: { id: string; name: string },
    details: object = {},
  ) =>
    audit.write(actor, {
      action,
      target: { type: "system", id, name },
      details: { host: host.name, ...details },
    });

  return [
    defineRoute({
      method: "GET",
      path: "/api/v1/systems",
      tag: "Systems",
      summary: "Every system and which hosts have it",
      query: PageQuery,
      response: pageOf(SystemOffer),
      handle: ({ query }) => pageOfList(systems.list(), query),
    }),
    defineRoute({
      method: "GET",
      path: "/api/v1/systems/:id",
      tag: "Systems",
      summary: "One system",
      params: z.object({ id: SystemId }),
      response: SystemOffer,
      handle: ({ params }) => systems.get(params.id),
    }),
    defineRoute({
      method: "GET",
      path: "/api/v1/licenses",
      tag: "Systems",
      summary: "Licenses that were accepted, with who and when",
      response: z.object({ licenses: z.array(AcceptedLicense) }),
      handle: () => ({ licenses: licenses.list() }),
    }),
    defineRoute({
      method: "GET",
      path: "/api/v1/hosts/:id/iso-files",
      tag: "Systems",
      summary: "Images in the data folder of a host",
      description:
        'The .iso files in the folder "iso" of its data folder, to build Windows from.',
      params: z.object({ id: Id }),
      response: z.object({ files: z.array(HostFile) }),
      handle: ({ params }) => hosts.get(params.id).request("systems.files", {}),
    }),
    defineRoute({
      method: "POST",
      path: "/api/v1/hosts/:id/systems/:system/build",
      example: {
        body: { accepted: ["windows"], source: { kind: "evaluation" } },
      },
      tag: "Systems",
      summary: "Starts to build a system on a host",
      description:
        "It answers when the build has started. Follow it in the system. A system that is there keeps working until the new one is done. A license has to be accepted once, later builds use that.",
      params: onHost,
      body: z.object({
        /** Licenses of the system you read and accept. */
        accepted: z.array(Id).max(10).default([]),
        /**
         * Only update the packages of the system that is there. This is faster
         * than a new build and needs no license again.
         */
        refresh: z.boolean().default(false),
        /**
         * What to make Windows from. Without it the host downloads it from
         * Microsoft, and takes the 90 day evaluation when Microsoft refuses.
         */
        source: BuildSource.optional(),
      }),
      handle: async ({ params, body, caller, client }) => {
        const { accepted, refresh, source } = body;
        const { host, system } = find(params);
        if (source && (refresh || system.family !== "windows")) {
          throw new Problem(
            "bad_request",
            "Only a new build of Windows can have a source",
          );
        }
        const { upload, ...from } = source ?? {};
        const offered =
          upload === undefined
            ? undefined
            : hostFiles.offer(host.id, uploads.get(upload, userOf(caller).id));
        const by = userOf(caller).name;
        const at = new Date().toISOString();
        const before = licenses.of(system.licenses);
        const fresh = system.licenses
          .filter((license) => accepted.includes(license))
          .filter((license) => !before.some((one) => one.license === license))
          .map((license) => ({ license, by, at }));
        try {
          await host.request("systems.build", {
            system: system.id,
            accepted: refresh ? [] : [...before, ...fresh],
            refresh,
            ...(source && { source: { ...from, file: offered?.ref } }),
          });
        } catch (error) {
          offered?.withdraw();
          throw error;
        }
        licenses.keep(fresh);
        // The host fetches it while it builds.
        if (offered) setTimeout(offered.withdraw, UPLOAD_MS).unref();
        const action = refresh
          ? "system.update_started"
          : "system.build_started";
        write({ caller, client }, action, host, system, {
          accepted,
          ...(source && { source: source.kind }),
        });
      },
    }),
    defineRoute({
      method: "GET",
      path: "/api/v1/hosts/:id/systems/:system/log",
      tag: "Systems",
      summary: "The log of the last build",
      description:
        'It comes in parts. Ask again from "next" until nothing new comes.',
      params: onHost,
      query: z.object({ from: z.coerce.number().int().min(0).default(0) }),
      response: SystemLog,
      handle: ({ params, query: { from } }) => {
        const { host, system } = find(params);
        return host.request("systems.log", { system: system.id, from });
      },
    }),
    defineRoute({
      method: "POST",
      path: "/api/v1/hosts/:id/systems/:system/cancel",
      tag: "Systems",
      summary: "Stops a build",
      params: onHost,
      handle: async ({ params, caller, client }) => {
        const { host, system } = find(params);
        await host.request("systems.cancel", { system: system.id });
        write({ caller, client }, "system.build_cancelled", host, system);
      },
    }),
    defineRoute({
      method: "DELETE",
      path: "/api/v1/hosts/:id/systems/:system",
      tag: "Systems",
      summary: "Deletes a system from a host",
      params: onHost,
      handle: async ({ params, caller, client }) => {
        const { host, system } = find(params);
        await host.request("systems.delete", { system: system.id });
        write({ caller, client }, "system.deleted", host, system);
      },
    }),
  ];
}
