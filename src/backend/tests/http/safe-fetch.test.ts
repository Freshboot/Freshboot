import { once } from "node:events";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, onTestFinished, test } from "vitest";
import {
  readAppLink,
  readLink,
  refusalOf,
  safeFetch,
  type FetchRules,
} from "../../http/safe-fetch.ts";

const none: FetchRules = { allow: [], own: [] };

describe("refusalOf", () => {
  test.each([
    "127.0.0.1",
    "10.0.0.1",
    "172.16.0.1",
    "192.168.1.1",
    "100.64.0.1",
    "169.254.169.254",
    "0.0.0.0",
    "::1",
    "::",
    "fc00::1",
    "fe80::1",
    "::ffff:10.0.0.1",
    "::ffff:127.0.0.1",
    "64:ff9b::a00:1",
    "2002:a00:1::",
  ])("refuses %s", (address) => {
    expect(refusalOf(address, none)).not.toBeNull();
  });

  test.each(["1.1.1.1", "93.184.216.34", "2606:4700::1111"])(
    "takes %s",
    (address) => {
      expect(refusalOf(address, none)).toBeNull();
    },
  );

  test("takes what an admin allows", () => {
    const rules = { allow: ["192.168.1.0/24"], own: [] };
    expect(refusalOf("192.168.1.5", rules)).toBeNull();
    expect(refusalOf("192.168.2.5", rules)).not.toBeNull();
  });

  test("never takes link local addresses", () => {
    const rules = { allow: ["169.254.0.0/16"], own: [] };
    expect(refusalOf("169.254.169.254", rules)).not.toBeNull();
  });

  test("opens the server's own address only by name", () => {
    const own = ["203.0.114.7"];
    expect(refusalOf("203.0.114.7", { allow: [], own })).not.toBeNull();
    expect(
      refusalOf("203.0.114.7", { allow: ["203.0.0.0/8"], own }),
    ).not.toBeNull();
    expect(refusalOf("203.0.114.7", { allow: own, own })).toBeNull();
  });
});

describe("readAppLink", () => {
  test.each([
    ["localsend/localsend", "https://github.com/localsend/localsend"],
    ["codeberg.org/a", "https://codeberg.org/a"],
    ["github.com/a/b", "https://github.com/a/b"],
    ["http://nas/app.exe", "http://nas/app.exe"],
  ])("reads %s", (text, link) => {
    expect(readAppLink(text).href).toBe(link);
  });
});

describe("readLink", () => {
  test("adds https", () => {
    expect(readLink("example.com/a").href).toBe("https://example.com/a");
  });

  test.each(["ftp://example.com", "file:///etc/passwd", "http://a:b@host"])(
    "refuses %s",
    (text) => {
      expect(() => readLink(text)).toThrow();
    },
  );
});

async function redirecting(to: (port: number) => string) {
  const server = http.createServer((req, res) => {
    if (req.url === "/ok") return void res.end("ok");
    const { port } = server.address() as AddressInfo;
    res.writeHead(302, { Location: to(port) }).end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  onTestFinished(() => void server.close());
  return (server.address() as AddressInfo).port;
}

/** Names that lead where the test says. */
const names: Record<string, string[]> = {
  "files.example": ["127.0.0.1"],
  "internal.example": ["10.0.0.5"],
  // One public and one private answer is refused too.
  "both.example": ["93.184.216.34", "192.168.0.1"],
};
const rules: FetchRules = {
  allow: ["127.0.0.1"],
  own: [],
  resolve: async (host) => (names[host] ?? []).map((address) => ({ address })),
};

describe("safeFetch", () => {
  test("connects to the address it checked", async () => {
    const port = await redirecting(() => "/ok");
    const answer = await safeFetch(
      new URL(`http://files.example:${port}/`),
      rules,
    );
    expect(answer.status).toBe(200);
    expect(answer.url.pathname).toBe("/ok");
    answer.body.destroy();
  });

  test.each([
    "http://internal.example/a",
    "http://both.example/a",
    "http://10.0.0.5/a",
    "http://[::ffff:10.0.0.5]/a",
    "http://169.254.169.254/latest/meta-data/",
  ])("refuses a redirect to %s", async (target) => {
    const port = await redirecting(() => target);
    await expect(
      safeFetch(new URL(`http://files.example:${port}/`), rules),
    ).rejects.toThrow(/not fetched/);
  });

  test("points to the settings only when they can help", async () => {
    const ask = (link: string) => safeFetch(new URL(link), rules);
    await expect(ask("http://10.0.0.5/")).rejects.toThrow(/admin can allow/);
    await expect(ask("http://169.254.169.254/")).rejects.toThrow(
      /never fetched$/,
    );
  });

  test("gives up on a loop", async () => {
    const port = await redirecting(() => "/again");
    await expect(
      safeFetch(new URL(`http://files.example:${port}/`), rules),
    ).rejects.toThrow(/too often/);
  });
});
