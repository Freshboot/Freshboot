/**
 * Puts the build of a test on its machines: once a machine is ready it installs
 * the file and opens the app, or opens the web address. Each step is an
 * operation like any other, so it shows in the timeline and survives a restart.
 */
import { defaultOpenSettings, type OpenSettings } from "../../types/apps.ts";
import type { HostParams } from "../../types/host-protocol.ts";
import type { Operation } from "../../types/tests.ts";
import type { HostFiles } from "../files/host-files.ts";
import type { HostRegistry } from "../hosts/registry.ts";
import { Problem } from "../http/errors.ts";
import { log } from "../log.ts";
import type { Operations } from "../machines/operations.ts";
import type { Records } from "../machines/records.ts";
import type { MachineRow, TestRow } from "../machines/tables.ts";
import type { Apps } from "./apps.ts";
import type { AppStore } from "./store.ts";
import type { AppRow, BuildRow } from "./tables.ts";

const INSTALL_SECONDS = 900;
/** On top of the install, for copying the file. */
const COPY_MS = 30 * 60_000;
const MARGIN_MS = 60_000;

interface Parts {
  hosts: HostRegistry;
  records: Records;
  operations: Operations;
  apps: Apps;
  store: AppStore;
  hostFiles: HostFiles;
}

export class Opening {
  private readonly parts: Parts;
  private closed = false;

  constructor(parts: Parts) {
    this.parts = parts;
    const { records, operations, hosts } = parts;
    records.news.on("changed", ({ id }) => this.soon(id));
    operations.news.on("ended", ({ machineId }) => this.soon(machineId));
    // Machines that became ready while their host was away.
    hosts.news.on("settled", ({ id }) => {
      for (const row of records.openOn(id)) this.soon(row.id);
    });
  }

  /** Looks at a machine once whatever told about it is over. */
  private soon(machineId: string): void {
    setImmediate(() => {
      if (this.closed) return;
      const row = this.parts.records.find(machineId);
      if (row) this.look(row);
    });
  }

  /** Does the next step for a machine, when there is one. */
  private look(row: MachineRow): void {
    const { records, apps, hosts } = this.parts;
    if (row.endedAt !== null || row.state.state !== "ready") return;
    const test = records.findTest(row.testId);
    if (test?.setup.build === undefined) return;
    // A lost host is looked at again when it is back.
    if (row.hostId === null || !hosts.find(row.hostId)?.settled) return;
    const build = apps.findBuild(test.setup.build);
    const app = build && apps.find(build.appId);
    if (!build || !app) return;
    try {
      this.step(row, test, app, build);
    } catch (error) {
      log.warn("a build could not be opened", { machine: row.id, error });
    }
  }

  private step(row: MachineRow, test: TestRow, app: AppRow, build: BuildRow) {
    const { operations } = this.parts;
    const done = operations.of(row.id, row.run);
    if (done.some(({ kind }) => kind === "launch")) return;
    const settings = app.install[row.systemId] ?? defaultOpenSettings;
    if (build.url !== null) {
      const target = { kind: "url", url: build.url } as const;
      return this.launch(row, test, settings, build.url, target);
    }
    const install = done.find(({ kind }) => kind === "install");
    if (!install) {
      this.install(row, test, settings, build);
      return;
    }
    // With "manual" a person goes through the installer and opens the app.
    if (install.state !== "done" || settings.mode === "manual") return;
    const result = install.result as { apps: { id: string; name: string }[] };
    const [added] = result.apps;
    if (settings.open !== null) {
      const target = { kind: "path", path: settings.open } as const;
      this.launch(row, test, settings, settings.open, target);
    } else if (added) {
      const target = { kind: "app", id: added.id } as const;
      this.launch(row, test, settings, added.name, target);
    }
  }

  /** Installs the file of the test once more on a machine. */
  installAgain(row: MachineRow, byId: string): Operation {
    const { records, apps } = this.parts;
    const test = records.findTest(row.testId);
    const buildId = test?.setup.build;
    const build = buildId ? apps.findBuild(buildId) : undefined;
    const app = build ? apps.find(build.appId) : undefined;
    const settings = app?.install[row.systemId] ?? defaultOpenSettings;
    const operation =
      test && build && this.install(row, test, settings, build, byId);
    if (!operation) {
      throw new Problem("not_found", "This test has no file to install");
    }
    return operation;
  }

  private install(
    row: MachineRow,
    test: TestRow,
    settings: OpenSettings,
    build: BuildRow,
    byId = test.ownerId,
  ): Operation | undefined {
    const { operations, apps, store, hostFiles } = this.parts;
    const file = apps.files(build.id).find(({ id }) => id === row.buildFile);
    if (row.hostId === null || file?.sha256 == null || file.size === null) {
      return undefined;
    }
    const offer = hostFiles.offer(row.hostId, {
      name: file.name,
      size: file.size,
      sha256: file.sha256,
      path: store.pathOf(file.sha256),
    });
    return operations.start(row, {
      kind: "install",
      subject: file.name,
      byId,
      params: {
        file: offer.ref,
        mode: settings.mode,
        arguments: settings.arguments,
        timeoutSeconds: INSTALL_SECONDS,
      },
      timeoutMs: INSTALL_SECONDS * 1000 + COPY_MS,
      after: offer.withdraw,
    });
  }

  private launch(
    row: MachineRow,
    test: TestRow,
    { waitSeconds }: OpenSettings,
    subject: string,
    target: HostParams<"machine.launch">["target"],
  ) {
    this.parts.operations.start(row, {
      kind: "launch",
      subject,
      byId: test.ownerId,
      params: { target, arguments: [], timeoutSeconds: waitSeconds },
      timeoutMs: waitSeconds * 1000 + MARGIN_MS,
    });
  }

  close(): void {
    this.closed = true;
  }
}
