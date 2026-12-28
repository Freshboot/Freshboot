/**
 * Puts the build of a test on its machines: once a machine is ready it installs
 * the file and opens the app, or opens the web address. Each step is an
 * operation like any other, so it shows in the timeline and survives a restart.
 */
import {
  defaultOpenSettings,
  type FileInfo,
  type OpenSettings,
} from "../../types/apps.ts";
import type {
  HostParams,
  HostResult,
  InstallMode,
} from "../../types/host-protocol.ts";
import type { Operation, Outcome } from "../../types/tests.ts";
import type { HostFiles, LocalFile } from "../files/host-files.ts";
import type { HostRegistry } from "../hosts/registry.ts";
import { Problem } from "../http/errors.ts";
import { log } from "../log.ts";
import type { Operations } from "../machines/operations.ts";
import type { Machines } from "../machines/machines.ts";
import type { Records } from "../machines/records.ts";
import type {
  MachineRow,
  OperationRow,
  TestRow,
} from "../machines/tables.ts";
import type { Apps } from "./apps.ts";
import type { AppStore } from "./store.ts";
import type { AppRow, BuildRow } from "./tables.ts";

/** What the host has to know about a file to install it. */
export function aboutFile({ kind, installer }: FileInfo) {
  return { kind, ...(installer !== null && { installer }) };
}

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
  machines: Machines;
}

type Offer = ReturnType<HostFiles["offer"]>;

/** Where the host puts the file for each way to install. */
const folderFor = (mode: InstallMode): "downloads" | "desktop" =>
  mode === "quiet" ? "downloads" : "desktop";

interface Subject {
  test: TestRow;
  build: BuildRow;
  app: AppRow;
  settings: OpenSettings;
}

/** What comes next for a ready machine with a build. */
export type Next =
  | { do: "install" }
  | {
      do: "launch";
      subject: string;
      target: HostParams<"machine.launch">["target"];
    }
  /** Something runs. */
  | { do: "wait" }
  /** Nothing is left to do. This says how it went. */
  | { do: "nothing"; outcome: End; message: string | null };

type End = Exclude<Outcome, "working">;

const end = (outcome: End, message: string | null = null): Next => ({
  do: "nothing",
  outcome,
  message,
});

/** How an install or launch ended that did not work. */
function broken(
  { state, error }: OperationRow,
  failed: "install_failed" | "crashed",
): Next {
  const message = error?.message ?? null;
  if (state === "timed_out") return end("timed_out", message);
  if (state === "cancelled") return end("closed", message);
  if (state === "unknown") return end("problem", message);
  return end(failed, message);
}

export class Opening {
  private readonly parts: Parts;
  private closed = false;
  /** Files that hosts copy while a machine starts, by machine. */
  private readonly early = new Map<string, Offer>();

  constructor(parts: Parts) {
    this.parts = parts;
    const { records, operations, hosts, machines } = parts;
    machines.bringFiles((row) => this.bring(row));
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
      if (!row || row.endedAt !== null) this.withdraw(machineId);
      if (row) this.look(row);
    });
  }

  private withdraw(machineId: string) {
    this.early.get(machineId)?.withdraw();
    this.early.delete(machineId);
  }

  /** What the test of a machine is about. Undefined without a build. */
  subject(row: MachineRow): Subject | undefined {
    const { records, apps } = this.parts;
    const test = records.findTest(row.testId);
    if (test?.setup.build === undefined) return undefined;
    const build = apps.findBuild(test.setup.build);
    const app = build && apps.find(build.appId);
    if (!build || !app) return undefined;
    const settings = app.install[row.systemId] ?? defaultOpenSettings;
    const mode = test.setup.install ?? settings.mode;
    return { test, build, app, settings: { ...settings, mode } };
  }

  /** The file a new machine will need, so its host can copy it early. */
  private bring(row: MachineRow) {
    const subject = this.subject(row);
    const file = subject && this.fileOf(row, subject.build);
    if (!file) return undefined;
    this.withdraw(row.id);
    const offer = this.offer(file);
    this.early.set(row.id, offer);
    return { file: offer.ref, folder: folderFor(subject.settings.mode) };
  }

  /** Does the next step for a machine, when there is one. */
  private look(row: MachineRow): void {
    const { hosts } = this.parts;
    if (row.endedAt !== null || row.state.state !== "ready") return;
    // A lost host is looked at again when it is back.
    if (row.hostId === null || !hosts.find(row.hostId)?.settled) return;
    const subject = this.subject(row);
    if (!subject) return;
    try {
      this.step(row, subject);
    } catch (error) {
      log.warn("a build could not be opened", { machine: row.id, error });
    }
  }

  private step(row: MachineRow, subject: Subject) {
    const { test, app, build, settings } = subject;
    const next = this.next(row, subject);
    if (next.do === "install") {
      this.install(row, test, settings, build, app);
    } else if (next.do === "launch") {
      this.launch(row, test, settings, next.subject, next.target);
    }
  }

  /** Follows from what was done in this run of the machine. */
  next(row: MachineRow, { build, settings }: Subject): Next {
    const done = this.parts.operations.of(row.id, row.run);
    const launched = done.findLast(({ kind }) => kind === "launch");
    if (launched) {
      if (launched.state === "running") return { do: "wait" };
      if (launched.state !== "done") return broken(launched, "crashed");
      const { outcome } = launched.result as HostResult<"machine.launch">;
      return end(outcome === "opened" ? "opened" : "not_opened");
    }
    if (build.url !== null) {
      const target = { kind: "url", url: build.url } as const;
      return { do: "launch", subject: build.url, target };
    }
    const install = done.find(({ kind }) => kind === "install");
    if (!install) {
      return this.fileOf(row, build)
        ? { do: "install" }
        : end("install_failed", "The file of this build is not here any more");
    }
    if (install.state === "running") return { do: "wait" };
    if (install.state !== "done") return broken(install, "install_failed");
    // Otherwise a person goes on from here and opens the app.
    if (settings.mode !== "quiet") return end("ready");
    const { apps, exitCode, message } =
      install.result as HostResult<"machine.install">;
    const [added] = apps;
    // An installer nobody knows is open for a person, even here.
    if (!added && exitCode === undefined) {
      return end("not_opened", message ?? "The installer waits for a person");
    }
    // What to open is the name of an app the installer added, or a path.
    const { open } = settings;
    const app = open === null ? added : apps.find(({ name }) => name === open);
    if (app) {
      const target = { kind: "app", id: app.id } as const;
      return { do: "launch", subject: app.name, target };
    }
    if (open !== null) {
      const target = { kind: "path", path: open } as const;
      return { do: "launch", subject: open, target };
    }
    return end(
      "not_opened",
      message ?? "It installed, but there was no app to open",
    );
  }

  /** Installs the file of the test once more on a machine. */
  installAgain(row: MachineRow, byId: string): Operation {
    const subject = this.subject(row);
    const operation =
      subject &&
      this.install(
        row,
        subject.test,
        subject.settings,
        subject.build,
        subject.app,
        byId,
      );
    if (!operation) {
      throw new Problem("not_found", "This test has no file to install");
    }
    return operation;
  }

  /** The file of a build that belongs on a machine, when it is here. */
  private fileOf(row: MachineRow, build: BuildRow) {
    const { apps, store } = this.parts;
    const file = apps.files(build.id).find(({ id }) => id === row.buildFile);
    if (row.hostId === null || file?.sha256 == null || file.size === null) {
      return undefined;
    }
    const { name, size, sha256, info } = file;
    const path = store.pathOf(sha256);
    return { hostId: row.hostId, info, local: { name, size, sha256, path } };
  }

  private offer({ hostId, local }: { hostId: string; local: LocalFile }) {
    return this.parts.hostFiles.offer(hostId, local);
  }

  private install(
    row: MachineRow,
    test: TestRow,
    settings: OpenSettings,
    build: BuildRow,
    app: AppRow,
    byId = test.ownerId,
  ): Operation | undefined {
    const { operations } = this.parts;
    const file = this.fileOf(row, build);
    if (!file) return undefined;
    const offer = this.offer(file);
    return operations.start(row, {
      kind: "install",
      subject: file.local.name,
      byId,
      params: {
        file: offer.ref,
        ...aboutFile(file.info),
        app: app.name,
        mode: settings.mode,
        arguments: settings.arguments,
        timeoutSeconds: INSTALL_SECONDS,
      },
      timeoutMs: INSTALL_SECONDS * 1000 + COPY_MS,
      after: () => {
        offer.withdraw();
        this.withdraw(row.id);
      },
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
