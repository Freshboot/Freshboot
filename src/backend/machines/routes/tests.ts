import { z } from "zod";
import { PageQuery, pageOf } from "../../../types/api.ts";
import { Id } from "../../../types/common.ts";
import { Sites } from "../../../types/network.ts";
import {
  KeptFile,
  Machine,
  NewTest,
  Test,
  TestChange,
  TestSystem,
  TestWait,
  TimelineEntry,
  Verdict,
} from "../../../types/tests.ts";
import { SystemId } from "../../../types/systems.ts";
import { userOf } from "../../auth/caller.ts";
import { pageOfList } from "../../http/paging.ts";
import { defineRoute, type Route } from "../../http/route.ts";
import type { Services } from "../../services.ts";
import type { TestRow } from "../tables.ts";

const params = z.object({ id: Id });
const tag = "Tests";

const target = ({ id, name }: Pick<TestRow, "id" | "name">) => ({
  type: "test",
  id,
  name,
});

export function testRoutes(services: Services): Route[] {
  const { artifacts, audit, connections, outcomes, records, tests } = services;
  const systemsOf = ({ setup }: Test) => ({
    systems: setup.systems.map(({ system }) => system),
  });
  return [
    defineRoute({
      method: "GET",
      path: "/api/v1/tests",
      example: { query: { open: "true" } },
      tag,
      summary: "Tests you may see, the newest first",
      query: PageQuery.extend({
        /** The id of a person, or "me". */
        owner: Id.optional(),
        /** Only tests that still have open machines, or only finished ones. */
        open: z.stringbool().optional(),
        /** Part of the name of the test or of its app. */
        q: z.string().trim().max(100).optional(),
        /** The id of an app. */
        app: Id.optional(),
        system: SystemId.optional(),
        /** What a person said about the test or one of its machines. */
        mark: Verdict.optional(),
      }),
      response: pageOf(Test),
      handle: ({ caller, query }) => tests.list(userOf(caller), query),
    }),
    defineRoute({
      method: "POST",
      path: "/api/v1/tests",
      example: {
        body: {
          name: "Release check",
          build: "b_5NcX8rWy2jFk7HaU",
          systems: [{ system: "windows-11" }, { system: "debian-13" }],
          record: true,
          lifetimeSeconds: 1800,
        },
      },
      tag,
      summary: "Opens machines as a new test",
      description:
        "It answers at once. Machines without room wait in a queue, and the test shows what became of each. With an Idempotency-Key header, sending the same request again gives the same test and opens nothing new, for as long as that test is kept.",
      headers: z.object({
        "idempotency-key": z
          .string()
          .regex(/^[\x21-\x7e]{1,200}$/)
          .optional(),
      }),
      body: NewTest,
      response: Test,
      heavy: true,
      handle: ({ body, headers, caller, client }) => {
        const key = headers["idempotency-key"];
        const { test, made } = tests.createOnce(body, userOf(caller), key);
        if (!made) return test;
        audit.write(
          { caller, client },
          {
            action: "test.created",
            target: target(test),
            details: systemsOf(test),
          },
        );
        return test;
      },
    }),
    defineRoute({
      method: "GET",
      path: "/api/v1/tests/:id",
      tag,
      summary: "One test with its machines",
      params,
      response: Test,
      handle: ({ params, caller }) =>
        tests.view(tests.get(params.id, caller, "see")),
    }),
    defineRoute({
      method: "GET",
      path: "/api/v1/tests/:id/wait",
      tag,
      summary: "Waits for the machines of a test",
      description:
        'It answers once what `until` asks for is there, or after `timeout` seconds with `done` false. With "settled" every machine has an outcome. With "opened" every machine opened what it was opened for, or one of them never will. Ask again while `done` is false.',
      params,
      query: z.object({
        until: z.enum(["opened", "settled"]).default("opened"),
        /** Seconds. */
        timeout: z.coerce.number().int().min(0).max(120).default(30),
      }),
      response: TestWait,
      handle: async ({ params, query, caller }) => {
        const { id } = tests.get(params.id, caller, "see");
        const waited = await outcomes.wait(id, query.until, query.timeout);
        // It may have been deleted or made private in the meantime.
        return {
          ...waited,
          test: tests.view(tests.get(id, caller, "see")),
        };
      },
    }),
    defineRoute({
      method: "PATCH",
      path: "/api/v1/tests/:id",
      tag,
      summary: "Renames a test or makes it private",
      params,
      body: TestChange,
      response: Test,
      handle: ({ params, body, caller, client }) => {
        const test = tests.change(tests.get(params.id, caller, "change"), body);
        audit.write(
          { caller, client },
          { action: "test.changed", target: target(test), details: body },
        );
        return tests.view(test);
      },
    }),
    defineRoute({
      method: "DELETE",
      path: "/api/v1/tests/:id",
      tag,
      summary: "Closes the machines of a test and deletes its results",
      params,
      handle: ({ params, caller, client }) => {
        const test = tests.get(params.id, caller, "change");
        tests.remove(test, userOf(caller).id);
        artifacts.removeOf(test.id);
        audit.write(
          { caller, client },
          { action: "test.deleted", target: target(test) },
        );
      },
    }),
    defineRoute({
      method: "POST",
      path: "/api/v1/tests/:id/machines",
      tag,
      summary: "Opens one more machine in a test that still runs",
      params,
      body: TestSystem,
      response: Machine,
      heavy: true,
      handle: ({ params, body, caller, client }) => {
        const test = tests.get(params.id, caller, "change");
        const machine = tests.addMachine(test, body, userOf(caller));
        audit.write(
          { caller, client },
          {
            action: "machine.opened",
            target: {
              type: "machine",
              id: machine.id,
              name: machine.system.name,
            },
            details: { test: test.name },
          },
        );
        return records.view(machine);
      },
    }),
    defineRoute({
      method: "POST",
      path: "/api/v1/tests/:id/run-again",
      tag,
      summary: "Opens the same machines again as a new test of yours",
      params,
      response: Test,
      heavy: true,
      handle: ({ params, caller, client }) => {
        const test = tests.runAgain(
          tests.get(params.id, caller, "see"),
          userOf(caller),
        );
        audit.write(
          { caller, client },
          {
            action: "test.created",
            target: target(test),
            details: systemsOf(test),
          },
        );
        return test;
      },
    }),
    defineRoute({
      method: "POST",
      path: "/api/v1/tests/:id/close",
      tag,
      summary: "Closes every machine of a test, the results stay",
      params,
      response: Test,
      handle: ({ params, caller, client }) => {
        const test = tests.get(params.id, caller, "change");
        tests.close(test, userOf(caller).id);
        audit.write(
          { caller, client },
          { action: "test.closed", target: target(test) },
        );
        return tests.view(test);
      },
    }),
    defineRoute({
      method: "GET",
      path: "/api/v1/tests/:id/timeline",
      tag,
      summary: "What happened to every machine of a test, oldest first",
      params,
      query: PageQuery,
      response: pageOf(TimelineEntry),
      handle: ({ params, query, caller }) =>
        records.timeline(tests.get(params.id, caller, "see").id, query),
    }),
    defineRoute({
      method: "GET",
      path: "/api/v1/tests/:id/sites",
      tag,
      summary: "What the machines of a test connected to, grouped by name",
      params,
      response: Sites,
      handle: ({ params, caller }) =>
        connections.sites(
          records.ofTest(tests.get(params.id, caller, "see").id),
        ),
    }),
    defineRoute({
      method: "PUT",
      path: "/api/v1/tests/:id/network",
      tag,
      summary: "Changes the network of every machine of a test at once",
      params,
      body: Machine.shape.network,
      response: Test,
      handle: async ({ params, body, caller, client }) => {
        const test = tests.get(params.id, caller, "change");
        await tests.setNetwork(test, body, userOf(caller).id);
        audit.write(
          { caller, client },
          {
            action: "test.network_changed",
            target: target(test),
            details: body,
          },
        );
        return tests.view(test);
      },
    }),
    defineRoute({
      method: "GET",
      path: "/api/v1/tests/:id/artifacts",
      tag,
      summary: "Screenshots, recordings and logs of a test, oldest first",
      params,
      query: PageQuery,
      response: pageOf(KeptFile),
      handle: ({ params, query, caller }) =>
        pageOfList(
          artifacts.ofTest(tests.get(params.id, caller, "see").id),
          query,
        ),
    }),
  ];
}
