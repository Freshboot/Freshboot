import { expect, it } from "vitest";
import { person, playHost } from "../lib/machines.ts";
import { testServer } from "../lib/server.ts";

it("gives numbers only when it is on and to who has the token", async () => {
  const server = await testServer({ dev: false });
  const { ask, account, url } = server;
  const { headers } = await account("admin");
  const get = (token?: string) =>
    fetch(`${url}/metrics`, {
      headers: token === undefined ? {} : { Authorization: `Bearer ${token}` },
    });
  expect((await get()).status).toBe(404);
  const { body } = await ask("POST /server/metrics", { headers });
  expect(body.token).toMatch(/^fbm_/);
  expect((await get()).status).toBe(401);
  expect((await get(`${body.token}x`)).status).toBe(401);
  // A session is no token.
  expect((await fetch(`${url}/metrics`, { headers })).status).toBe(401);

  const host = playHost();
  await host.connect(server);
  const admin = person(server, headers);
  const test = await admin.open(2);
  for (const { id } of test.machines) {
    await expect.poll(() => admin.state(id)).toBe("ready");
  }
  const answer = await get(body.token);
  expect(answer.headers.get("Content-Type")).toContain("version=0.0.4");
  const text = await answer.text();
  expect(text).toContain(
    'freshboot_machines{system="debian-13",state="ready"} 2\n',
  );
  expect(text).toContain('freshboot_host_up{host="This server"} 1\n');
  expect(text).toMatch(/freshboot_host_memory_bytes\{host="This server"\} \d+/);
  // Every line is one Prometheus can read.
  for (const line of text.trimEnd().split("\n")) {
    expect(line).toMatch(
      /^(# (HELP|TYPE) \w+ .+|\w+(\{(\w+="[^"]*",?)+\})? -?[\d.]+)$/,
    );
  }

  const next = await ask("POST /server/metrics", { headers });
  expect((await get(body.token)).status).toBe(401);
  expect((await get(next.body.token)).status).toBe(200);
  await ask("DELETE /server/metrics", { headers });
  expect((await get(next.body.token)).status).toBe(404);
});
