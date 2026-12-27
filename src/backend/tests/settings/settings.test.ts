import { expect, it } from "vitest";
import { defaultSettings } from "../../../types/settings.ts";
import { Settings } from "../../settings/settings.ts";
import { testServer } from "../lib/server.ts";

it("changes only what is sent and checks it", async () => {
  const { ask, account, services } = await testServer({ dev: false });
  const { headers } = await account("admin");
  const change = (body: unknown) => ask("PATCH /settings", { headers, body });
  expect((await ask("GET /settings", { headers })).body).toEqual(
    defaultSettings,
  );
  const { body } = await change({
    "server.publicUrl": "https://Fresh.example/some/path",
  });
  const changed = {
    ...defaultSettings,
    "server.publicUrl": "https://fresh.example",
  };
  expect(body).toEqual(changed);
  expect((await change({ "sessions.idleDays": 0 })).status).toBe(400);
  expect((await change({ nonsense: 1 })).status).toBe(400);
  expect((await change({ "server.publicUrl": "javascript:x" })).status).toBe(
    400,
  );
  // Another start reads the same.
  expect(new Settings(services.db).all()).toEqual(changed);

  const invite = await ask("POST /invites", {
    headers,
    body: { role: "viewer" },
  });
  expect(invite.body.link).toMatch(/^https:\/\/fresh\.example\/invite#/);
});

it("uses the default for what it can't read", async () => {
  const { services } = await testServer();
  services.db.$client.exec(
    `INSERT INTO settings VALUES ('sessions.idleDays', '"x"'), ('sessions.maxDays', '{'), ('old', '1')`,
  );
  expect(new Settings(services.db).all()).toEqual(defaultSettings);
});
