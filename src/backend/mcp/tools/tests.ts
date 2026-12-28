import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { App, Build } from "../../../types/apps.ts";
import type {
  KeptFile,
  Operation,
  SystemOffer,
  Test,
  TestWait,
} from "../../../types/tests.ts";
import { Problem } from "../../http/errors.ts";
import { operationText, testText } from "../format.ts";
import { quoted } from "../text.ts";
import { addTool, type Agent, type Call } from "../tool.ts";

/**
 * Clients give up on a tool after about a minute, so no tool waits longer than
 * this. What takes longer goes on and is asked about again.
 */
export const WAIT_SECONDS = 45;

const id = z.string().max(100);

/** Adds every machine of a test to the timeline with what was done. */
function onAll(agent: Agent, call: Call, test: Test, did: string): void {
  for (const machine of test.machines) {
    const row = agent.services.records.find(machine.id);
    if (row && row.endedAt === null) call.on(row, did);
  }
}

/** Waits for the files of a build, which may still be downloading. */
async function ready(agent: Agent, build: Build): Promise<Build | null> {
  const until = Date.now() + 30_000;
  let now = build;
  while (now.state === "fetching") {
    if (Date.now() >= until) return null;
    await new Promise((done) => setTimeout(done, 500));
    now = await agent.api<Build>("GET /api/v1/builds/:id", {
      params: { id: build.id },
    });
  }
  return now;
}

export function testTools(server: McpServer, agent: Agent): void {
  addTool(server, agent, "list_systems", {
    description:
      "Lists the systems you can open, like Windows 11 or Debian, with their ids. Use the ids in open_test.",
    input: z.object({}),
    reads: true,
    run: async () => {
      const { items } = await agent.api<{ items: SystemOffer[] }>(
        "GET /api/v1/systems",
        { query: { limit: "200" } },
      );
      if (items.length === 0) return "No system is built yet.";
      return items
        .map((system) => {
          const { account, form, available } = system;
          return [
            `- ${system.id}: ${system.name}`,
            system.name.includes(system.version) ? "" : ` ${system.version}`,
            `, ${form}`,
            available ? "" : ", not available now",
            account
              ? `, signs in as ${account.user} with password ${account.password}`
              : "",
          ].join("");
        })
        .join("\n");
    },
  });

  addTool(server, agent, "list_apps", {
    description:
      "Lists the apps that are already in Freshboot, newest first, with the id of their newest build for open_test.",
    input: z.object({
      name: z
        .string()
        .max(100)
        .optional()
        .describe("Only apps with this in their name"),
    }),
    reads: true,
    run: async ({ name }) => {
      const { items, next } = await agent.api<{
        items: App[];
        next: string | null;
      }>("GET /api/v1/apps", {
        query: { limit: "50", ...(name && { q: name }) },
      });
      if (items.length === 0) {
        return name ? "No app has that in its name." : "There are no apps yet.";
      }
      const lines = items.map(({ name, newest, covers }) => {
        if (!newest) return `- ${quoted(name)}: no build`;
        const version = newest.version
          ? `, version ${quoted(newest.version)}`
          : "";
        const state = newest.state === "ready" ? "" : `, ${newest.state}`;
        const systems = covers.length > 0 ? covers.join(", ") : "no system";
        return `- ${quoted(name)}: build ${newest.id}${version}${state}, has files for ${systems}`;
      });
      if (next) lines.push("There are more. Give name to find one.");
      return lines.join("\n");
    },
  });

  const opening = z.object({
    systems: z
      .array(z.string().max(64))
      .min(1)
      .max(10)
      .describe(
        "Ids from list_systems. Each opens one brand new machine, the same id twice opens two.",
      ),
    link: z
      .string()
      .max(2048)
      .optional()
      .describe(
        "Link to an app file, or to a GitHub repo or release. Freshboot downloads it and installs it on each machine",
      ),
    build: id.optional().describe("Id of a build from list_apps, like b_..."),
    upload: id
      .optional()
      .describe("Id of a finished app upload, installed like a link"),
    web_address: z
      .string()
      .max(2048)
      .optional()
      .describe("A web app to open in the browser of each machine"),
    ...(agent.bridge && {
      local_file: z
        .string()
        .max(4096)
        .optional()
        .describe("Path of an app file on your computer to send and install"),
    }),
    name: z.string().max(100).optional().describe("A name for the test"),
    install: z
      .enum(["quiet", "manual", "copy"])
      .optional()
      .describe(
        "quiet installs without asking anything, manual puts the file on the desktop and opens it so you click through the installer, copy only puts it there. Missing means as set for the app",
      ),
    network: z
      .enum(["internet", "off"])
      .optional()
      .describe("off opens the machines without any network"),
    minutes: z
      .int()
      .min(1)
      .max(1440)
      .optional()
      .describe("How long the machines may stay open"),
  });

  addTool(server, agent, "open_test", {
    description:
      "Opens brand new machines, optionally with an app installed on them, and waits until they are ready. Give at most one of link, build, upload and web_address. Machines you don't use for some minutes close on their own. Call close when you are done.",
    input: opening,
    run: async (args, call) => {
      const { systems, install, network, minutes } = args;
      const { link, upload, web_address: web } = args;
      if (
        [args.build, link, upload, web].filter((one) => one !== undefined)
          .length > 1
      ) {
        throw new Problem(
          "bad_request",
          "Give only one of link, build, upload and web_address",
        );
      }
      let build = args.build;
      if (link !== undefined || upload !== undefined || web !== undefined) {
        const added = await agent.api<Build>("POST /api/v1/builds", {
          body:
            upload !== undefined
              ? { uploads: [upload] }
              : { link: link ?? web, ...(web !== undefined && { as: "web" }) },
        });
        const fetched = await ready(agent, added);
        if (!fetched) {
          return `The files of build ${added.id} are still downloading. Call open_test again in a moment with build "${added.id}".`;
        }
        if (fetched.state === "failed") {
          throw new Problem(
            "conflict",
            "The files of this link could not be downloaded",
          );
        }
        build = added.id;
      }
      const test = await agent.api<Test>("POST /api/v1/tests", {
        body: {
          name: args.name ?? `Test by ${agent.name}`.slice(0, 100),
          build,
          install,
          systems: systems.map((system) => ({ system })),
          ...(network && { network: { mode: network } }),
          ...(minutes && { lifetimeSeconds: minutes * 60 }),
        },
      });
      call.about(test);
      onAll(agent, call, test, "Opened the machine");
      const waited = await agent.api<TestWait>("GET /api/v1/tests/:id/wait", {
        params: { id: test.id },
        query: { until: "opened", timeout: String(WAIT_SECONDS) },
      });
      return testText(waited.test, waited);
    },
  });

  addTool(server, agent, "test_status", {
    description:
      "How a test and its machines are doing, and waits for them. With operation instead, waits for something that still runs, like a long install or command. Without both it lists your open tests.",
    input: z.object({
      test: id.optional(),
      operation: id
        .optional()
        .describe("The id an answer gave for something that still runs"),
      until: z
        .enum(["opened", "settled"])
        .default("opened")
        .describe(
          "opened: every app or web page was seen open. settled: every machine has an outcome, also a failed one",
        ),
      wait_seconds: z.int().min(0).max(WAIT_SECONDS).default(30),
    }),
    reads: true,
    run: async ({ test, operation, until, wait_seconds: wait }, call) => {
      if (operation !== undefined) {
        const found = await agent.api<Operation>("GET /api/v1/operations/:id", {
          params: { id: operation },
          query: { wait: String(wait) },
        });
        return operationText(found);
      }
      if (test !== undefined) {
        const waited = await agent.api<TestWait>("GET /api/v1/tests/:id/wait", {
          params: { id: test },
          query: { until, timeout: String(wait) },
        });
        call.about(waited.test);
        return testText(waited.test, waited);
      }
      const { items } = await agent.api<{ items: Test[] }>(
        "GET /api/v1/tests",
        { query: { open: "true", owner: "me", limit: "20" } },
      );
      if (items.length === 0) return "You have no open tests.";
      return items.map((one) => testText(one)).join("\n\n");
    },
  });

  addTool(server, agent, "close", {
    description:
      "Closes machines. Everything on them is gone, the results of the test stay. Give a test to close all of its machines, or one machine.",
    input: z.object({ test: id.optional(), machine: id.optional() }),
    run: async ({ test, machine }, call) => {
      if ((test === undefined) === (machine === undefined)) {
        throw new Problem("bad_request", "Give a test or a machine");
      }
      if (machine !== undefined) {
        const row = agent.services.records.get(machine, agent.caller, "change");
        assertNobodyUses(agent, machine);
        await agent.api("POST /api/v1/machines/:id/close", {
          params: { id: machine },
        });
        call.on(row, "Closed the machine");
        return `Machine ${machine} is closing. Everything on it is deleted. The results of its test stay.`;
      }
      const found = await agent.api<Test>("GET /api/v1/tests/:id", {
        params: { id: test as string },
      });
      for (const one of found.machines) {
        if (one.endedAt === null) assertNobodyUses(agent, one.id);
      }
      const closed = await agent.api<Test>("POST /api/v1/tests/:id/close", {
        params: { id: found.id },
      });
      call.about(closed);
      return `All machines of test ${closed.id} ${quoted(closed.name)} are closing. Everything on them is deleted. The results stay, get_results shows them.`;
    },
  });

  addTool(server, agent, "share_link", {
    description:
      "Makes a link a person can open to watch a test live, and to take over when control is true. Only share it with your person.",
    input: z.object({
      test: id,
      control: z
        .boolean()
        .default(false)
        .describe("Whoever opens the link may also click and type"),
      hours: z.int().min(1).max(168).default(24),
    }),
    run: async ({ test, control, hours }, call) => {
      const found = await agent.api<Test>("GET /api/v1/tests/:id", {
        params: { id: test },
      });
      const made = await agent.api<{ link: string }>("POST /api/v1/shares", {
        body: { kind: "live", test, control, hours },
      });
      call.about(found);
      onAll(agent, call, found, "Made a link to watch");
      return `${made.link}\nIt works for ${hours} hours.${made.link.startsWith("/") ? " This server has no public address set, so put its address in front." : ""}`;
    },
  });

  addTool(server, agent, "get_results", {
    description:
      "What came out of a test: the outcome of each machine, its notes and marks, and its screenshots, recordings, logs and lists of changes.",
    input: z.object({ test: id }),
    reads: true,
    run: async ({ test }, call) => {
      const waited = await agent.api<TestWait>("GET /api/v1/tests/:id/wait", {
        params: { id: test },
        query: { until: "settled", timeout: "0" },
      });
      call.about(waited.test);
      const { items } = await agent.api<{ items: KeptFile[] }>(
        "GET /api/v1/tests/:id/artifacts",
        { params: { id: test }, query: { limit: "200" } },
      );
      const marks = [waited.test, ...waited.test.machines].flatMap((one) =>
        one.mark
          ? [
              `- ${one.id} marked ${one.mark.verdict} by ${one.mark.by?.name ?? "someone"}: ${quoted(one.mark.comment)}`,
            ]
          : [],
      );
      const files = items.map(
        (file) =>
          `- ${file.id} ${file.kind} of ${file.machine} at ${file.at}, ${file.size} bytes, ${file.state}`,
      );
      return [
        testText(waited.test, waited),
        marks.length > 0 ? `Marks:\n${marks.join("\n")}` : "No marks.",
        files.length > 0 ? `Files:\n${files.join("\n")}` : "No files.",
        `They are all in the test on the website, and GET /api/v1/tests/${test}/download gives one archive.`,
      ].join("\n\n");
    },
  });
}

/** A person who took over is not interrupted. */
export function assertNobodyUses(agent: Agent, machineId: string): void {
  const person = agent.services.screens.controller(machineId);
  if (person) {
    throw new Problem(
      "conflict",
      `${person.name} took over this machine in a browser. You can't click, type, wipe or close it until they let go. You can still look.`,
    );
  }
}
