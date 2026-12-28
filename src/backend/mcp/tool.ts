import type { CallToolResult, McpServer } from "@modelcontextprotocol/server";
import type { z } from "zod";
import type { UserCaller } from "../auth/caller.ts";
import type { Client } from "../http/addresses.ts";
import { Problem } from "../http/errors.ts";
import { log } from "../log.ts";
import { actingAgent } from "../machines/agent.ts";
import type { MachineRow } from "../machines/tables.ts";
import type { Services } from "../services.ts";
import type { Api } from "./api.ts";
import type { Memory } from "./memory.ts";

export type Content = CallToolResult["content"];

/** Everything about the one who calls a tool. */
export interface Agent {
  services: Services;
  api: Api;
  caller: UserCaller;
  client: Client;
  keyId: string;
  /** The name of its API key. */
  name: string;
  memory: Memory;
  /** It comes through `freshboot mcp`, which can read and write local files. */
  bridge: boolean;
}

/** What a tool call was about, for the audit log and the timeline. */
export interface Call {
  /** The call used this machine. `once` leaves out the same text in a row. */
  on(row: MachineRow, did: string, once?: boolean): void;
  /** The call was about this test. */
  about(test: { id: string; name: string }): void;
  /** Says in the answer what a person did with the machine meanwhile. */
  seen(row: MachineRow): void;
}

interface Tool<S extends z.ZodObject> {
  description: string;
  input: S;
  /** It only looks, a client may call it without asking its person. */
  reads?: boolean;
  run(args: z.output<S>, call: Call): Promise<Content | string>;
}

export function addTool<S extends z.ZodObject>(
  server: McpServer,
  agent: Agent,
  name: string,
  { description, input, reads = false, run }: Tool<S>,
): void {
  const { audit, records, screens } = agent.services;
  server.registerTool(
    name,
    {
      description,
      // A name a tool doesn't have is a mistake the agent should hear about.
      inputSchema: input.strict() as z.ZodObject,
      annotations: { readOnlyHint: reads, openWorldHint: false },
    },
    (args: unknown) => {
      const acting = {
        userId: agent.caller.id,
        name: agent.name,
        noted: new Set<string>(),
      };
      return actingAgent.run(acting, async (): Promise<CallToolResult> => {
        const used = new Map<string, { did: string; once: boolean }>();
        const rows = new Map<string, MachineRow>();
        const notices: string[] = [];
        let target: { type: string; id: string; name: string } | undefined;
        const call: Call = {
          on(row, did, once = false) {
            used.set(row.id, { did, once });
            rows.set(row.id, row);
          },
          about(test) {
            target = { type: "test", id: test.id, name: test.name };
          },
          seen(row) {
            const known = agent.memory.of(row.id, agent.keyId);
            const now = screens.controller(row.id);
            const since = screens.takenSince(row.id, known.calledAt);
            if (now) {
              notices.push(
                `${now.name} is in control of this machine right now. You can look, but not click or type until they let go.`,
              );
            } else if (since) {
              notices.push(
                `${since.name} took control of this machine since your last call and has let go. Look at the screen again before you go on.`,
              );
            }
            known.calledAt = Date.now();
          },
        };
        let answer: CallToolResult;
        try {
          const content = await run(args as z.output<S>, call);
          answer = {
            content:
              typeof content === "string"
                ? [{ type: "text", text: content }]
                : content,
          };
        } catch (error) {
          if (!(error instanceof Problem)) {
            log.error("a tool of an agent failed", { tool: name, error });
          }
          const message =
            error instanceof Problem
              ? error.message
              : "Something went wrong on the server";
          answer = {
            content: [{ type: "text", text: message }],
            isError: true,
          };
        }
        for (const [id, { did, once }] of used) {
          const row = rows.get(id) as MachineRow;
          // What it did may have left an entry that names the agent already.
          if (!acting.noted.has(id)) {
            records.agentNote(row, did, agent.caller.id, once);
          }
          target ??= {
            type: "machine",
            id,
            name: records.view(row).system.name,
          };
        }
        audit.write(
          { caller: agent.caller, client: agent.client },
          {
            action: "agent.called",
            ...(target && { target }),
            details: { tool: name, agent: agent.name },
            ok: !answer.isError,
          },
        );
        for (const text of notices) {
          answer.content.push({ type: "text", text });
        }
        return answer;
      });
    },
  );
}
