import { expect, it } from "vitest";
import { recognize } from "@/new-test/recognize";

it.each([
  ["Freshboot/Freshboot", "github", "https://github.com/Freshboot/Freshboot"],
  [
    "github.com/a/b/releases/tag/v1",
    "github",
    "https://github.com/a/b/releases/tag/v1",
  ],
  [
    "https://example.com/setup.exe?x=1",
    "file",
    "https://example.com/setup.exe?x=1",
  ],
  ["example.com", "web", "https://example.com"],
  ["localhost:3000", "web", "https://localhost:3000"],
  ["http://10.0.0.5/app", "web", "http://10.0.0.5/app"],
])("knows %s", (text, kind, link) => {
  expect(recognize(` ${text} `)).toMatchObject({ kind, link });
});

it.each([
  "",
  "Notes",
  "my app",
  "setup.exe",
  "ftp://example.com/a.deb",
  "javascript:alert(1)",
])("takes %j as a name", (text) => expect(recognize(text)).toBeNull());
