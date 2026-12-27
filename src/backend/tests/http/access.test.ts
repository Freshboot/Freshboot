import { expect, it } from "vitest";
import { WebSocket } from "ws";
import { readRules } from "../../http/authz.ts";
import { roles } from "../../../types/accounts.ts";
import { playHost, person } from "../lib/machines.ts";
import { openLink } from "../lib/shares.ts";
import { testServer } from "../lib/server.ts";

type Answer = "ok" | "sign in" | "not allowed";

/** Only what the access check itself says, not what a route finds wrong. */
function answerOf(status: number, body: string): Answer {
  if (status === 401 && /Sign in first|This link has ended/.test(body)) {
    return "sign in";
  }
  if (
    status === 403 &&
    /You are not allowed to do this|An API key can't do this/.test(body)
  ) {
    return "not allowed";
  }
  return "ok";
}

/** What authz.json promises, worked out here once more on its own. */
function promised(access: string, session: boolean, who: string): Answer {
  if (access === "public") return "ok";
  // The cookie of a link counts for nothing but that link, so everywhere else
  // a guest is nobody, and on the routes for guests everyone else is.
  if (access === "guest") return who === "guest" ? "ok" : "sign in";
  if (who === "nobody" || who === "guest") return "sign in";
  if (access === "host") return who === "host" ? "ok" : "not allowed";
  if (who === "host") return "not allowed";
  const [kind = "", role = ""] = who.split(" ");
  if (session && kind === "key") return "not allowed";
  const enough = { viewer: 0, member: 1, admin: 2 } as Record<string, number>;
  return (enough[role] ?? -1) >= (enough[access] ?? 9) ? "ok" : "not allowed";
}

const rules = Object.entries(readRules());

it("covers every route", () => {
  expect(rules.length).toBeGreaterThan(30);
});

it.each(rules)("%s", async (route, rule) => {
  const server = await testServer({ dev: false });
  const [method = "", pattern = ""] = route.split(" ");
  const host = playHost();
  await host.connect(server);
  const ada = person(server, (await server.account("member", "ada")).headers);
  const test = await ada.open();
  const { link, share } = await ada.must("POST /shares", {
    kind: "live",
    test: test.id,
    control: true,
  });
  const guest = await openLink(server, link);
  const path = pattern.replace(":share", share.id).replace(/:\w+/g, "none");

  const callers: Record<string, Record<string, string>> = {
    nobody: {},
    host: { Authorization: `Bearer ${server.services.hostToken}` },
    guest: guest.headers,
  };
  for (const role of roles) {
    const { headers, key } = await server.account(role);
    callers[`session ${role}`] = headers;
    callers[`key ${role}`] = key.headers;
  }

  const http = async (headers: Record<string, string>) => {
    const stop = new AbortController();
    const response = await fetch(server.url + path, {
      method,
      headers: { "Content-Type": "application/json", ...headers },
      ...(["POST", "PATCH", "PUT"].includes(method) && { body: "{}" }),
      signal: stop.signal,
    });
    const isStream = response.headers
      .get("content-type")
      ?.startsWith("text/event-stream");
    const body = isStream ? "" : await response.text();
    stop.abort();
    expect(response.status).toBeLessThan(500);
    return answerOf(response.status, body);
  };
  const socket = (headers: Record<string, string>) =>
    new Promise<Answer>((resolve) => {
      const ws = new WebSocket(server.ws + path, { headers });
      ws.on("error", () => {});
      ws.once("open", () => {
        ws.terminate();
        resolve("ok");
      });
      ws.once("unexpected-response", (_, response) => {
        let body = "";
        response.on("data", (part) => (body += part));
        response.on("end", () =>
          resolve(answerOf(response.statusCode ?? 0, body)),
        );
      });
    });

  const answers: Record<string, Answer> = {};
  for (const [who, headers] of Object.entries(callers)) {
    answers[who] = await (method === "WS" ? socket : http)(headers);
  }
  expect(answers).toEqual(
    Object.fromEntries(
      Object.keys(callers).map((who) => [
        who,
        promised(rule.access, rule.session ?? false, who),
      ]),
    ),
  );
});
