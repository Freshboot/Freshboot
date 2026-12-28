import { pipeline } from "node:stream/promises";
import type { Response } from "express";
import { z } from "zod";
import { Id } from "../../../types/common.ts";
import { hostMethods, PhoneSettings } from "../../../types/host-protocol.ts";
import { Operation } from "../../../types/tests.ts";
import { aboutFile } from "../../apps/opening.ts";
import { userOf } from "../../auth/caller.ts";
import { can, type Caller } from "../../auth/permissions.ts";
import { readFile } from "../../hosts/streams.ts";
import { Problem } from "../../http/errors.ts";
import { defineRoute, type Route } from "../../http/route.ts";
import type { Services } from "../../services.ts";

const params = z.object({ id: Id });
const tag = "Machines";

const waiting = z.object({
  /** How many seconds to wait for the end before the answer comes. */
  wait: z.coerce.number().int().min(0).max(120).default(30),
});
const ABOUT_WAITING =
  "It answers with 200 when it is over, and `state` says how it went. After `wait` seconds it answers with 202, then follow it with GET /api/v1/operations/{id}.";

const PHONE_SETTINGS =
  "Dark mode, how large text is, the language and where the phone is. Windows and Linux machines don't have them.";

const Seconds = z.int().min(1).max(3600);
const { shape: installing } = hostMethods["machine.install"].params;
const { shape: launching } = hostMethods["machine.launch"].params;
const { shape: running } = hostMethods["machine.exec"].params;
const { shape: putting } = hostMethods["machine.put_file"].params;
const { path: Path } = hostMethods["machine.list_files"].params.shape;

/** On top of the time for the thing itself, like for copying the file. */
const COPY_MS = 30 * 60_000;
const MARGIN_MS = 30_000;
/** A host gives up after 5 minutes, and may finish one for an install first. */
const CHANGES_MS = 10 * 60_000 + MARGIN_MS;

/** Everything a person can do with a machine, for programs. */
export function actionRoutes(services: Services): Route[] {
  const {
    hostFiles,
    machines,
    opening,
    operations,
    records,
    screens,
    streams,
    uploads,
  } = services;

  const answer = async (operation: Operation, wait: number, res: Response) => {
    const after = await operations.wait(operation.id, wait);
    if (after.state === "running") res.status(202);
    return after;
  };
  /** A machine somebody wants to use right now, not only look at. */
  const use = (id: string, caller: Caller) => {
    const row = records.get(id, caller, "change");
    const host = machines.usable(row);
    machines.used(id);
    return { row, host };
  };
  /** An upload as a file the host of a machine can fetch. */
  const offer = (id: string, caller: Caller, file: string) => {
    const { row, host } = use(id, caller);
    const local = uploads.get(file, userOf(caller).id);
    return { row, local, ...hostFiles.offer(host.id, local) };
  };

  return [
    defineRoute({
      method: "GET",
      path: "/api/v1/operations/:id",
      tag,
      summary: "How something that takes a while goes",
      description:
        "With `wait` it answers when it is over, or after this many seconds.",
      params,
      query: waiting.extend({ wait: waiting.shape.wait.default(0) }),
      response: Operation,
      handle: ({ params, query, caller }) => {
        const operation = operations.find(params.id);
        const machine = operation && records.find(operation.machineId);
        const test = machine && records.findTest(machine.testId);
        if (!test || !can(caller, "see", test)) {
          throw new Problem("not_found", "There is no such operation");
        }
        return operations.wait(params.id, query.wait);
      },
    }),
    defineRoute({
      method: "POST",
      path: "/api/v1/machines/:id/install",
      tag,
      summary: "Puts an uploaded file on a machine and installs it",
      description: `Without a file it installs the one from the test again, with the settings of its app. ${ABOUT_WAITING}`,
      params,
      query: waiting,
      body: z.object({
        /** The id of an upload. */
        file: Id.optional(),
        mode: installing.mode.default("quiet"),
        arguments: installing.arguments.default([]),
        timeoutSeconds: Seconds.default(900),
      }),
      response: Operation,
      handle: async ({ params, query, body, caller, res }) => {
        const { file, ...rest } = body;
        if (file === undefined) {
          const { row } = use(params.id, caller);
          const again = opening.installAgain(row, userOf(caller).id);
          return answer(again, query.wait, res);
        }
        use(params.id, caller);
        const { found } = await uploads.read(file, userOf(caller).id);
        const { row, local, ref, withdraw } = offer(params.id, caller, file);
        const operation = operations.start(row, {
          kind: "install",
          subject: local.name,
          byId: userOf(caller).id,
          params: {
            ...rest,
            file: ref,
            ...(found && aboutFile(found)),
            ...(found?.name && { app: found.name.slice(0, 200) }),
          },
          timeoutMs: rest.timeoutSeconds * 1000 + COPY_MS,
          after: withdraw,
        });
        return answer(operation, query.wait, res);
      },
    }),
    defineRoute({
      method: "GET",
      path: "/api/v1/machines/:id/apps",
      tag,
      summary: "The apps that were installed on a machine",
      description:
        "Everything that can be opened and was not there when the machine was new, also when a person installed it.",
      params,
      response: hostMethods["machine.apps"].result,
      handle: ({ params, caller }) => {
        const { host } = use(params.id, caller);
        return host.request("machine.apps", { machine: params.id });
      },
    }),
    defineRoute({
      method: "POST",
      path: "/api/v1/machines/:id/uninstall",
      tag,
      summary: "Uninstalls an app",
      description: `It only ends well when the app is gone. ${ABOUT_WAITING}`,
      params,
      query: waiting,
      body: z.object({
        /** The id of an app, like GET /api/v1/machines/{id}/apps gives it. */
        app: hostMethods["machine.uninstall"].params.shape.app,
        timeoutSeconds: Seconds.default(600),
      }),
      response: Operation,
      handle: ({ params, query, body, caller, res }) => {
        const row = records.get(params.id, caller, "change");
        const operation = operations.start(row, {
          kind: "uninstall",
          subject: body.app,
          byId: userOf(caller).id,
          params: body,
          timeoutMs: body.timeoutSeconds * 1000 + MARGIN_MS,
        });
        return answer(operation, query.wait, res);
      },
    }),
    defineRoute({
      method: "POST",
      path: "/api/v1/machines/:id/launch",
      tag,
      summary: "Opens an app or a web address and says what was seen",
      description: ABOUT_WAITING,
      params,
      query: waiting,
      body: z.object({
        target: launching.target,
        arguments: launching.arguments.default([]),
        /** How long to look for a window. */
        timeoutSeconds: Seconds.default(30),
      }),
      response: Operation,
      handle: ({ params, query, body, caller, res }) => {
        const { target } = body;
        const row = records.get(params.id, caller, "change");
        const operation = operations.start(row, {
          kind: "launch",
          subject:
            target.kind === "app"
              ? target.id
              : target.kind === "path"
                ? target.path
                : target.url,
          byId: userOf(caller).id,
          params: body,
          timeoutMs: body.timeoutSeconds * 1000 + MARGIN_MS,
        });
        return answer(operation, query.wait, res);
      },
    }),
    defineRoute({
      method: "POST",
      path: "/api/v1/machines/:id/command",
      tag,
      summary: "Runs a command and gives what it printed",
      description: ABOUT_WAITING,
      params,
      query: waiting,
      body: z.object({
        command: running.command,
        as: running.as.default("user"),
        timeoutSeconds: Seconds.default(60),
      }),
      response: Operation,
      handle: ({ params, query, body, caller, res }) => {
        const row = records.get(params.id, caller, "change");
        const operation = operations.start(row, {
          kind: "command",
          subject: body.command,
          byId: userOf(caller).id,
          params: body,
          timeoutMs: body.timeoutSeconds * 1000 + MARGIN_MS,
        });
        return answer(operation, query.wait, res);
      },
    }),
    defineRoute({
      method: "POST",
      path: "/api/v1/machines/:id/files",
      tag,
      summary: "Puts an uploaded file on a machine",
      description: ABOUT_WAITING,
      params,
      query: waiting,
      body: z.object({
        /** The id of an upload. */
        file: Id,
        folder: putting.folder.default("downloads"),
      }),
      response: Operation,
      handle: ({ params, query, body, caller, res }) => {
        const { row, local, ref, withdraw } = offer(
          params.id,
          caller,
          body.file,
        );
        const operation = operations.start(row, {
          kind: "put_file",
          subject: local.name,
          byId: userOf(caller).id,
          params: { file: ref, folder: body.folder },
          timeoutMs: COPY_MS,
          after: withdraw,
        });
        return answer(operation, query.wait, res);
      },
    }),
    defineRoute({
      method: "POST",
      path: "/api/v1/machines/:id/screenshot",
      tag,
      summary: "Takes a picture of the screen and keeps it with the test",
      description: ABOUT_WAITING,
      params,
      query: waiting,
      response: Operation,
      handle: ({ params, query, caller, res }) => {
        const row = records.get(params.id, caller, "change");
        const operation = operations.start(row, {
          kind: "screenshot",
          subject: "",
          byId: userOf(caller).id,
          params: {},
          timeoutMs: MARGIN_MS,
        });
        return answer(operation, query.wait, res);
      },
    }),
    defineRoute({
      method: "POST",
      path: "/api/v1/machines/:id/logs",
      tag,
      summary: "Collects the logs of a machine and keeps them with the test",
      description: ABOUT_WAITING,
      params,
      query: waiting,
      body: z.object({
        since: hostMethods["machine.logs"].params.shape.since,
      }),
      response: Operation,
      handle: ({ params, query, body, caller, res }) => {
        const row = records.get(params.id, caller, "change");
        const operation = operations.start(row, {
          kind: "logs",
          subject: "",
          byId: userOf(caller).id,
          params: body.since === undefined ? {} : { since: body.since },
          timeoutMs: 2 * MARGIN_MS,
        });
        return answer(operation, query.wait, res);
      },
    }),
    defineRoute({
      method: "POST",
      path: "/api/v1/machines/:id/changes",
      tag,
      summary: "Lists what is different from a clean copy of the system",
      description: `This also happens by itself after every install and uninstall. ${ABOUT_WAITING}`,
      params,
      query: waiting,
      response: Operation,
      handle: ({ params, query, caller, res }) => {
        const row = records.get(params.id, caller, "change");
        const operation = operations.start(row, {
          kind: "changes",
          subject: "",
          byId: userOf(caller).id,
          params: {},
          timeoutMs: CHANGES_MS,
        });
        return answer(operation, query.wait, res);
      },
    }),
    defineRoute({
      method: "POST",
      path: "/api/v1/machines/:id/input",
      tag,
      summary: "Types, clicks and scrolls, in this order",
      description:
        "Positions are pixels of the machine's screen. It is refused while somebody else is in control.",
      params,
      body: hostMethods["machine.input"].params.omit({ machine: true }),
      handle: async ({ params, body, caller }) => {
        const { host } = use(params.id, caller);
        screens.assertFree(params.id, userOf(caller).id);
        screens.gaveText(params.id, userOf(caller).id);
        await host.request("machine.input", { machine: params.id, ...body });
      },
    }),
    defineRoute({
      method: "GET",
      path: "/api/v1/machines/:id/clipboard",
      tag,
      summary: "The text in the clipboard of a machine",
      params,
      response: hostMethods["machine.clipboard"].result,
      handle: ({ params, caller }) => {
        const { host } = use(params.id, caller);
        return host.request("machine.clipboard", { machine: params.id });
      },
    }),
    defineRoute({
      method: "PUT",
      path: "/api/v1/machines/:id/clipboard",
      tag,
      summary: "Puts a text into the clipboard of a machine",
      params,
      body: hostMethods["machine.clipboard"].result,
      response: hostMethods["machine.clipboard"].result,
      handle: ({ params, body: { text }, caller }) => {
        const { host } = use(params.id, caller);
        screens.assertFree(params.id, userOf(caller).id);
        screens.gaveText(params.id, userOf(caller).id);
        return host.request("machine.clipboard", { machine: params.id, text });
      },
    }),
    defineRoute({
      method: "GET",
      path: "/api/v1/machines/:id/phone",
      tag,
      summary: "The settings of a phone or tablet",
      description: PHONE_SETTINGS,
      params,
      response: PhoneSettings,
      handle: ({ params, caller }) => {
        const { host } = use(params.id, caller);
        const settings = {};
        return host.request("machine.phone", { machine: params.id, settings });
      },
    }),
    defineRoute({
      method: "PATCH",
      path: "/api/v1/machines/:id/phone",
      tag,
      summary: "Changes the settings of a phone or tablet",
      description: PHONE_SETTINGS,
      params,
      body: PhoneSettings,
      response: PhoneSettings,
      handle: ({ params, body: settings, caller }) => {
        const { host } = use(params.id, caller);
        screens.assertFree(params.id, userOf(caller).id);
        return host.request("machine.phone", { machine: params.id, settings });
      },
    }),
    defineRoute({
      method: "GET",
      path: "/api/v1/machines/:id/files",
      tag,
      summary: "What is in a folder of a machine",
      params,
      query: z.object({ path: Path }),
      response: hostMethods["machine.list_files"].result,
      handle: ({ params, query: { path }, caller }) => {
        const { host } = use(params.id, caller);
        return host.request("machine.list_files", { machine: params.id, path });
      },
    }),
    defineRoute({
      method: "GET",
      path: "/api/v1/machines/:id/files/content",
      tag,
      summary: "Gets a file from a machine",
      description:
        "The connection breaks when the file could not be read to its end.",
      params,
      query: z.object({ path: Path }),
      raw: "application/octet-stream",
      handle: async ({ params, query: { path }, caller, res }) => {
        const { host } = use(params.id, caller);
        const stream = await streams.open(host, {
          kind: "file",
          machine: params.id,
          path,
        });
        const parts = readFile(stream);
        // A file that can't be read is an answer with the reason.
        const first = await parts.next();
        res.attachment(path.split(/[\\/]/).at(-1));
        res.type("application/octet-stream");
        await pipeline(async function* () {
          if (first.done) return;
          yield first.value;
          yield* parts;
        }, res);
      },
    }),
  ];
}
