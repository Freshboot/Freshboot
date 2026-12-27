import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { and, asc, eq } from "drizzle-orm";
import type { Artifact } from "../../types/host-protocol.ts";
import type { KeptFile } from "../../types/tests.ts";
import { newId } from "../crypto/tokens.ts";
import type { EventBus } from "../events/bus.ts";
import type { HostRegistry } from "../hosts/registry.ts";
import type { RemoteHost } from "../hosts/remote-host.ts";
import { readFile, type HostStreams } from "../hosts/streams.ts";
import { Problem } from "../http/errors.ts";
import { log } from "../log.ts";
import type { Records } from "../machines/records.ts";
import { machines } from "../machines/tables.ts";
import { artifacts } from "./tables.ts";

/** How each kind is sent to a browser. What the host says does not count. */
const types: Record<KeptFile["kind"], string> = {
  screenshot: "image/png",
  recording: "video/mp4",
  log: "application/x-ndjson",
  changes: "application/x-ndjson",
};

const TRIES = 5;
/** Files that come from one host at the same time. */
const AT_ONCE = 4;
/** This much of the disk stays free, the database needs it too. */
const SPARE_BYTES = 1024 ** 3;

interface Parts {
  /** The folder for all results. */
  dir: string;
  records: Records;
  hosts: HostRegistry;
  streams: HostStreams;
  events: EventBus;
}

type Row = typeof artifacts.$inferSelect;

function toKept({ machineId, ...row }: Row): KeptFile {
  return { ...row, machine: machineId, type: types[row.kind] };
}

/**
 * Files machines leave behind. The server fetches each one, checks it, and only
 * then the host may delete its copy.
 */
export class Artifacts {
  private readonly parts: Parts;
  private readonly coming = new Map<string, Promise<KeptFile>>();
  /** For each host how many come, and who waits for one of them to end. */
  private readonly lanes = new Map<
    string,
    { busy: number; waiting: (() => void)[] }
  >();
  private closed = false;

  constructor(parts: Parts) {
    this.parts = parts;
    const quietly = (host: RemoteHost, artifact: Artifact) =>
      this.fetch(host, artifact).catch((error: unknown) =>
        log.warn("a file of a machine did not arrive", {
          host: host.id,
          artifact: artifact.id,
          error,
        }),
      );
    parts.hosts.news.on("artifact.ready", (host, { artifact }) => {
      void quietly(host, artifact);
    });
    parts.hosts.onSettle(async (host) => {
      const { artifacts: left } = await host.request("artifact.list", {});
      for (const artifact of left) void quietly(host, artifact);
    });
  }

  /** Brings a file over, unless it is here or on its way. */
  fetch(host: RemoteHost, artifact: Artifact): Promise<KeptFile> {
    const key = `${host.id}/${artifact.id}`;
    const coming = this.coming.get(key);
    if (coming) return coming;
    const here = this.parts.records.db
      .select()
      .from(artifacts)
      .where(
        and(
          eq(artifacts.hostId, host.id),
          eq(artifacts.hostArtifactId, artifact.id),
        ),
      )
      .get();
    if (here) {
      this.dropOn(host, artifact);
      return Promise.resolve(toKept(here));
    }
    const fetching = this.inLane(host.id, () =>
      this.bring(host, artifact),
    ).finally(() => this.coming.delete(key));
    this.coming.set(key, fetching);
    return fetching;
  }

  private async inLane<T>(hostId: string, work: () => Promise<T>): Promise<T> {
    const lane = this.lanes.get(hostId) ?? { busy: 0, waiting: [] };
    this.lanes.set(hostId, lane);
    if (lane.busy >= AT_ONCE) {
      await new Promise<void>((resolve) => lane.waiting.push(resolve));
    }
    lane.busy += 1;
    try {
      return await work();
    } finally {
      lane.busy -= 1;
      lane.waiting.shift()?.();
    }
  }

  private dropOn(host: RemoteHost, { id }: Artifact) {
    host.request("artifact.delete", { artifact: id }).catch(() => {
      // It is on the list of the next connection, then this comes again.
    });
  }

  private async bring(host: RemoteHost, artifact: Artifact) {
    const { records, dir, events } = this.parts;
    const machine = records.find(artifact.machine);
    if (machine?.hostId !== host.id) {
      this.dropOn(host, artifact);
      throw new Problem("not_found", "The test of this file was deleted");
    }
    const { kind, name, size, sha256, run } = artifact;
    const { bavail, bsize } = await fs.promises.statfs(dir);
    if (size > bavail * bsize - SPARE_BYTES) {
      throw new Problem("too_large", "The server has no room for this file");
    }
    const row: Row = {
      id: newId("a"),
      machineId: machine.id,
      hostId: host.id,
      hostArtifactId: artifact.id,
      run,
      kind,
      name,
      size,
      sha256,
      at: host.ourTime(artifact.at),
    };
    const file = this.fileOf(machine.testId, row.id);
    await fs.promises.mkdir(path.dirname(file), {
      recursive: true,
      mode: 0o700,
    });
    try {
      await this.download(host, artifact, file);
      if (this.closed) throw new Problem("cancelled", "The server stops");
      if (!records.find(machine.id)) {
        throw new Problem("not_found", "The test of this file was deleted");
      }
      records.db.insert(artifacts).values(row).run();
    } catch (error) {
      await fs.promises.rm(file, { force: true });
      throw error;
    }
    const kept = toKept(row);
    events.publish("artifact.added", kept, records.audience(machine.testId));
    this.dropOn(host, artifact);
    return kept;
  }

  /** Goes on where it stopped when the connection breaks. */
  private async download(
    host: RemoteHost,
    { id, size, sha256 }: Artifact,
    file: string,
  ) {
    const hash = createHash("sha256");
    let written = 0;
    const out = await fs.promises.open(file, "wx", 0o600);
    try {
      for (let tries = 1; ; tries += 1) {
        try {
          const stream = await this.parts.streams.open(host, {
            kind: "artifact",
            artifact: id,
            offset: written,
          });
          for await (const part of readFile(stream)) {
            if (written + part.length > size) {
              throw new Problem("too_large", "The file is larger than it said");
            }
            await out.writeFile(part);
            hash.update(part);
            written += part.length;
          }
          break;
        } catch (error) {
          const again =
            error instanceof Problem &&
            (error.code === "host_lost" || error.code === "timed_out") &&
            host.connected &&
            !this.closed &&
            tries < TRIES;
          if (!again) throw error;
          await sleep(500 * tries);
        }
      }
    } finally {
      await out.close();
    }
    if (written !== size || hash.digest("hex") !== sha256) {
      throw new Problem("internal", "The file arrived damaged");
    }
  }

  private fileOf(testId: string, id: string): string {
    return path.join(this.parts.dir, testId, id);
  }

  /** A file with the test it belongs to and where it is. */
  find(id: string) {
    const row = this.parts.records.db
      .select()
      .from(artifacts)
      .where(eq(artifacts.id, id))
      .get();
    const machine = row && this.parts.records.find(row.machineId);
    if (!machine) return null;
    const { testId } = machine;
    return { kept: toKept(row), testId, path: this.fileOf(testId, id) };
  }

  /** Every file of a test, oldest first. */
  ofTest(testId: string): KeptFile[] {
    return this.parts.records.db
      .select({ row: artifacts })
      .from(artifacts)
      .innerJoin(machines, eq(machines.id, artifacts.machineId))
      .where(eq(machines.testId, testId))
      .orderBy(asc(artifacts.at), asc(artifacts.id))
      .all()
      .map(({ row }) => toKept(row));
  }

  removeOf(testId: string): void {
    fs.rm(
      path.join(this.parts.dir, testId),
      { recursive: true, force: true },
      (error) => {
        if (error) log.warn("the files of a test were not deleted", { error });
      },
    );
  }

  close(): void {
    this.closed = true;
  }
}
