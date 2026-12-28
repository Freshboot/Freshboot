// A running container of the image, from the outside.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { client } from "./client.ts";

/** DOCKER=podman uses Podman. */
export const docker = process.env.DOCKER ?? "docker";
export const run = async (...args: string[]) =>
  (
    await promisify(execFile)(docker, args, { maxBuffer: 16 << 20 })
  ).stdout.trim();

export const SERVER = "node";
export const HOST = "freshboot-host";
export const MACHINE = "qemu-system-x86_64";

/** Tries until it is true, and says what it waited for when it never is. */
export async function until<T>(
  what: string,
  check: () => T | Promise<T>,
  seconds = 60,
): Promise<NonNullable<T>> {
  const end = Date.now() + seconds * 1000;
  let last: unknown;
  while (Date.now() < end) {
    try {
      const value = await check();
      if (value) return value;
    } catch (error) {
      last = error;
    }
    await sleep(200);
  }
  throw new Error(`waited ${seconds} s for: ${what}`, { cause: last });
}

/** Looks into a container by its name. */
export function look(name: string) {
  const shell = (line: string) => run("exec", name, "sh", "-c", line);

  /** The programs in the container with their user and rights. */
  async function programs() {
    const list = await shell(
      "for p in /proc/[0-9]*; do echo pid ${p#/proc/}; echo Program: $(basename \"$(tr '\\0' '\\n' < $p/cmdline | head -n 1)\"); cat $p/status; done 2>/dev/null",
    );
    return list.split(/^pid /m).flatMap((text) => {
      const field = (key: string) =>
        new RegExp(`^${key}:\\s+(\\S+)`, "m").exec(text)?.[1] ?? "";
      return field("Program")
        ? [
            {
              pid: Number.parseInt(text),
              name: field("Program"),
              uid: Number(field("Uid")),
              rights: Number.parseInt(field("CapBnd"), 16),
              effective: Number.parseInt(field("CapEff"), 16),
              noNewPrivileges: field("NoNewPrivs") === "1",
              seccomp: field("Seccomp"),
            },
          ]
        : [];
    });
  }

  const the = async (part: string) => {
    const found = (await programs()).filter(({ name }) => name === part);
    assert.equal(found.length, 1, `there is one ${part}`);
    return found[0];
  };
  const crash = async (part: string) =>
    shell(`kill -9 ${(await the(part)).pid}`);

  return { shell, programs, the, crash };
}

/** Signs in, or makes the first account with "setup". */
export async function signIn(
  url: string,
  account: { username: string; password: string },
  path: "sign-in" | "setup" = "sign-in",
) {
  const response = await fetch(`${url}/api/v1/auth/${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(account),
  });
  assert(response.ok, `${path} answered ${response.status}`);
  const cookie = response.headers.getSetCookie()[0]?.split(";")[0] ?? "";
  return Object.assign(client(url, { Cookie: cookie }), { cookie });
}
