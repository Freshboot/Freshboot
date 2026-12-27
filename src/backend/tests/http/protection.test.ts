import { expect, it } from "vitest";
import { AddressList, networkOf } from "../../http/addresses.ts";
import { PASSWORD, refusal, testServer } from "../lib/server.ts";

it("refuses changes another website asks for", async () => {
  const { ask, account, url, ws, services } = await testServer({ dev: false });
  const { headers } = await account("admin");
  const change = async (more: Record<string, string>) =>
    (
      await ask("PATCH /settings", {
        headers: { ...headers, ...more },
        body: { "sessions.idleDays": 3 },
      })
    ).status;
  expect(await change({ Origin: "https://evil.example" })).toBe(403);
  expect(await change({ Origin: "null" })).toBe(403);
  expect(await change({ Origin: "http://127.0.0.1:1" })).toBe(403);
  expect(await change({ "Sec-Fetch-Site": "cross-site" })).toBe(403);
  expect(await change({ "Sec-Fetch-Site": "same-site" })).toBe(403);
  expect(services.settings.get("sessions.idleDays")).toBe(7);
  expect(await change({ Origin: url })).toBe(200);
  expect(await change({})).toBe(200);
  expect(await refusal(`${ws}/host/v1/control`, { Origin: "null" })).toBe(403);

  // Nobody can be signed in to somebody else's account either.
  const signIn = await ask("POST /auth/sign-in", {
    headers: { Origin: "https://evil.example" },
    body: { username: "admin", password: PASSWORD },
  });
  expect(signIn.status).toBe(403);

  const Origin = "https://fresh.example";
  expect(await change({ Origin })).toBe(403);
  services.settings.change({ "server.publicUrl": Origin });
  expect(await change({ Origin })).toBe(200);
});

it("sends security headers with everything", async () => {
  const { url } = await testServer({ dev: false });
  for (const path of ["/api/v1/health", "/api/v1/hosts", "/nothing.js"]) {
    const { headers } = await fetch(url + path);
    expect(headers.get("content-security-policy")).toContain(
      "script-src 'self';",
    );
    expect(headers.get("x-content-type-options")).toBe("nosniff");
    expect(headers.get("x-frame-options")).toBe("DENY");
    expect(headers.get("x-powered-by")).toBeNull();
  }
});

it("limits how often sign in can be asked", async () => {
  const { ask } = await testServer({ dev: false });
  const check = () => ask("POST /auth/link", { body: { token: "x" } });
  const answers = await Promise.all(Array.from({ length: 70 }, check));
  const count = (status: number) =>
    answers.filter((answer) => answer.status === status).length;
  expect([count(422), count(429)]).toEqual([60, 10]);
  const refused = await check();
  expect(refused.body.error.code).toBe("too_many_requests");
  expect(refused.headers.get("retry-after")).not.toBeNull();
  // Looking around is not limited by that.
  expect((await ask("GET /auth")).status).toBe(200);
});

it("believes only a trusted proxy", async () => {
  const forwarded = {
    "X-Forwarded-For": "1.2.3.4, 203.0.113.9, 10.0.0.2",
    "X-Forwarded-Proto": "https",
    "X-Forwarded-Host": "fresh.example",
    Origin: "https://fresh.example",
  };
  const signIn = async (trustProxy: string[]) => {
    const server = await testServer({ dev: false, trustProxy });
    const { user } = await server.account("viewer");
    const answer = await server.ask("POST /auth/sign-in", {
      headers: forwarded,
      body: { username: "viewer", password: PASSWORD },
    });
    const [newest] = server.services.sessions.list(user.id, null);
    return { ...answer, server, address: newest?.address };
  };
  expect((await signIn([])).status).toBe(403);
  const { status, headers, cookie, address, server } = await signIn([
    "127.0.0.0/8",
    "10.0.0.0/8",
  ]);
  expect(status).toBe(200);
  // The first one could be made up by the browser.
  expect(address).toBe("203.0.113.9");
  expect(cookie).toMatch(/^__Host-freshboot_session=/);
  expect(headers.get("set-cookie")).toContain("Secure");
  const ask = async (more: Record<string, string>) =>
    (await server.ask("GET /systems", { headers: { ...more, Cookie: cookie } }))
      .status;
  expect(await ask(forwarded)).toBe(200);
  expect(await ask({})).toBe(401);
});

it("reads address lists", () => {
  const list = new AddressList(["10.0.0.0/8", "192.168.1.5", "2001:db8::/32"]);
  expect(list.has("10.9.8.7")).toBe(true);
  expect(list.has("192.168.1.5")).toBe(true);
  expect(list.has("192.168.1.6")).toBe(false);
  expect(list.has("2001:db8:1::1")).toBe(true);
  expect(list.has("nonsense")).toBe(false);
  for (const wrong of ["", "10.0.0.0/33", "10.0.0.0/", "a.b", "1.1.1.1/8/8"]) {
    expect(() => new AddressList([wrong])).toThrow("not an address");
  }
  expect(networkOf("2001:db8:1:2:3:4:5:6")).toBe("2001:db8:1:2::/64");
  expect(networkOf("2001:db8::1")).toBe(networkOf("2001:db8::2"));
  expect(networkOf("10.0.0.1")).toBe("10.0.0.1");
});
