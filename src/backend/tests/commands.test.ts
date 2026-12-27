import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { testServer } from "./lib/server.ts";

const main = path.resolve(import.meta.dirname, "../main.ts");

it("helps somebody who can't sign in, while the server runs", async () => {
  const { ask, account, dataDir, services } = await testServer({ dev: false });
  const { headers } = await account("admin", "ada");
  const run = (...args: string[]) =>
    promisify(execFile)(process.execPath, [main, ...args], {
      env: { ...process.env, FRESHBOOT_DATA: dataDir },
    });
  expect((await run("list-users")).stdout).toMatch(/^ada +admin +active/);
  const { stdout } = await run("reset-password", "ADA");
  const token = /\/reset#([\w-]+)/.exec(stdout)?.[1];
  const password = "another good one";
  expect(
    (await ask("POST /auth/reset", { body: { token, password } })).status,
  ).toBe(204);
  expect((await ask("GET /systems", { headers })).status).toBe(401);
  expect(
    services.audit.list({ limit: 1, action: "account.reset_link_created" })
      .items[0],
  ).toMatchObject({ via: "command", target: { name: "ada" } });
  expect(services.audit.check().ok).toBe(true);
  // Codes and passwords that are off are no dead end either.
  const { users, settings } = services;
  const ada = users.findByName("ada")!;
  users.setSecondStep(ada.id, "sealed");
  settings.change({ "auth.passwords": false });
  const hints = (await run("reset-password", "ada")).stdout;
  expect(hints).toContain("reset-codes ada");
  expect(hints).toContain("allow-passwords");
  await run("reset-codes", "ada");
  expect(users.get(ada.id).secondStep).toBeNull();
  const signIn = { body: { username: "ada", password } };
  expect((await ask("POST /auth/sign-in", signIn)).status).toBe(403);
  await run("allow-passwords");
  expect((await ask("POST /auth/sign-in", signIn)).body.status).toBe(
    "signed_in",
  );
  await expect(run("reset-password", "eve")).rejects.toMatchObject({
    code: 1,
    stderr: "There is no account called eve\n",
  });
  await expect(run("format-disk")).rejects.toMatchObject({ code: 1 });
}, 20_000);
