import fs from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";
import { Vault } from "../../crypto/vault.ts";
import { testServer } from "../lib/server.ts";

it("opens only with the same key and context", () => {
  const vault = new Vault("a key");
  const sealed = vault.seal("git-token:1", "gh_töken");
  expect(sealed).not.toContain("gh_");
  expect(vault.seal("git-token:1", "gh_töken")).not.toBe(sealed);
  expect(vault.open("git-token:1", sealed)).toBe("gh_töken");
  expect(() => vault.open("git-token:2", sealed)).toThrow("git-token:2");
  expect(() => new Vault("other").open("git-token:1", sealed)).toThrow();
  const last = sealed.at(-3) === "A" ? "B" : "A";
  const changed = `${sealed.slice(0, -3)}${last}${sealed.slice(-2)}`;
  expect(() => vault.open("git-token:1", changed)).toThrow();
  expect(() => vault.open("git-token:1", "v1.short")).toThrow("broken");
  expect(vault.open("empty", vault.seal("empty", ""))).toBe("");
});

it("keeps its key where only the server can read it", async () => {
  const { dataDir } = await testServer();
  for (const name of ["vault-key", "host-token"]) {
    const { mode } = fs.statSync(path.join(dataDir, "keys", name));
    expect(mode & 0o777).toBe(0o600);
  }
});
