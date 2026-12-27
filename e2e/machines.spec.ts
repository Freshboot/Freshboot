import { createHash } from "node:crypto";
import type { KeptFile, OperationResult } from "../src/types/tests.ts";
import type { ScreenFrame } from "../src/types/screen-protocol.ts";
import { client } from "./lib/client.ts";
import { expect, test } from "./lib/stack.ts";

const systems = [{ system: "debian-13" }];

test("an app is installed, used and gone after a wipe", async ({ stack }) => {
  const api = client(stack.url);
  const opened = await api.open({ name: "Notes 1.0", systems });
  const id = opened.machines[0]?.id ?? "";
  await expect.poll(() => api.state(id)).toBe("ready");

  const { id: file } = await api.upload("notes.deb", Buffer.alloc(3e6, 1));
  const installed = await api.act(id, "install", { file });
  expect(installed).toMatchObject({ state: "done", result: { exitCode: 0 } });
  const { apps } = installed.result as OperationResult<"install">;
  expect(
    await api.act(id, "launch", { target: { kind: "app", id: apps[0]?.id } }),
  ).toMatchObject({ state: "done", result: { outcome: "opened" } });

  const frames: ScreenFrame[] = [];
  const pictures = () => frames.filter(({ type }) => type === "tiles").length;
  const screen = await api.watch(id, (frame) => frames.push(frame));
  await expect.poll(pictures).toBeGreaterThan(0);
  screen.send({ type: "wantControl", take: true });
  await expect
    .poll(() =>
      frames.findLast(
        (frame) => frame.type === "control" && frame.control.type === "access",
      ),
    )
    .toMatchObject({ control: { control: true } });
  const before = pictures();
  screen.send({ type: "pointer", x: 300, y: 300, buttons: 1 });
  await expect.poll(pictures).toBeGreaterThan(before);

  expect(await api.act(id, "command", { command: "exit 3" })).toMatchObject({
    state: "done",
    result: { exitCode: 3 },
  });
  expect(await api.act(id, "screenshot")).toMatchObject({ state: "done" });
  const { items } = await api.call<{ items: KeptFile[] }>(
    "GET",
    `/tests/${opened.id}/artifacts`,
  );
  // The recording of the machine is there too.
  const shots = items.filter((file) => file.kind === "screenshot");
  expect(shots).toMatchObject([{ type: "image/png" }]);
  const [picture] = shots;
  const kept = await fetch(`${stack.url}/api/v1/artifacts/${picture?.id}`);
  const sha256 = createHash("sha256")
    .update(await kept.bytes())
    .digest("hex");
  expect(sha256).toBe(picture?.sha256);

  const files = () => api.call("GET", `/machines/${id}/files?path=/`);
  expect(await files()).toMatchObject({ files: [{ name: "notes.deb" }] });
  await api.call("POST", `/machines/${id}/wipe`);
  await expect
    .poll(async () => (await api.machine(id)).state)
    .toMatchObject({ state: "ready", run: 2 });
  expect(await files()).toMatchObject({ files: [] });
  await api.call("POST", `/tests/${opened.id}/close`);
  await expect.poll(() => api.state(id)).toBe("closed");
  expect(await api.call("GET", `/tests/${opened.id}`)).toMatchObject({
    state: "finished",
  });
});

test("a failed install says why", async ({ stack }) => {
  const api = client(stack.url);
  const opened = await api.open({ name: "Bad", systems });
  const id = opened.machines[0]?.id ?? "";
  await expect.poll(() => api.state(id)).toBe("ready");
  const { id: file } = await api.upload("fail-install.deb", Buffer.from("x"));
  expect(await api.act(id, "install", { file })).toMatchObject({
    state: "failed",
    error: { code: "installer_failed" },
  });
  expect((await api.machine(id)).failure).toMatchObject({ step: "installing" });
});

test("machines outlive a restart of the server", async ({ stack }) => {
  const api = client(stack.url);
  const opened = await api.open({ name: "Stays", systems });
  const id = opened.machines[0]?.id ?? "";
  await expect.poll(() => api.state(id)).toBe("ready");
  await stack.restartServer();
  expect(await api.machine(id)).toMatchObject({
    lost: false,
    state: { state: "ready", run: 1 },
  });

  // A host that crashed has no machines any more.
  await stack.stopHost("SIGKILL");
  await stack.startHost();
  await expect
    .poll(() => api.machine(id))
    .toMatchObject({
      state: { state: "closed" },
      failure: { code: "missing" },
    });
});

test("a host that is stopped closes its machines first", async ({ stack }) => {
  const api = client(stack.url);
  const opened = await api.open({ name: "Goes", systems });
  const id = opened.machines[0]?.id ?? "";
  await expect.poll(() => api.state(id)).toBe("ready");
  await stack.stopHost();
  expect(await api.machine(id)).toMatchObject({
    state: { state: "closed" },
    failure: null,
  });
});
