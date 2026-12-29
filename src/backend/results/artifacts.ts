import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { and, asc, eq, sum } from "drizzle-orm";
import type { Artifact, GrowingRecording } from "../../types/host-protocol.ts";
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
import { artifacts, type ArtifactRow } from "./tables.ts";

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
/** How often the new part of a running recording is brought over. */
const PULL_MS = 5000;
/** No recording is larger, hosts end them at 4 GiB. */
const MAX_RECORDING = 6 * 1024 ** 3;
/** The start of a recording changes once more when it is finished. */
const HEAD_BYTES = 40;
/** The host of files that did not come from one, like edited copies. */
const NO_HOST = "";

interface Parts {
  /** The folder for all results. */
  dir: string;
  records: Records;
  hosts: HostRegistry;
  streams: HostStreams;
  events: EventBus;
}

/**
 * Files machines leave behind. The server fetches each one, checks it, and only
 * then the host may delete its copy. A recording is brought over while it is
 * made, so little is left to do at the end.
 */
export class Artifacts {
  private readonly parts: Parts;
  private readonly coming = new Map<string, Promise<KeptFile>>();
  /** Recordings whose new part is on its way, by id. */
  private readonly pulling = new Map<string, Promise<void>>();
  /** For each host how many come, and who waits for one of them to end. */
  private readonly lanes = new Map<
    string,
    { busy: number; waiting: (() => void)[] }
  >();
  private readonly timer: NodeJS.Timeout;
  private closed = false;

  constructor(parts: Parts) {
    this.parts = parts;
    const { hosts } = parts;
    hosts.news.on("artifact.ready", (host, { artifact }) => {
      this.quietly(host, artifact);
    });
    hosts.news.on("recording.started", (host, recording) => {
      this.started(host, recording);
    });
    hosts.news.on("artifact.dropped", (host, { artifact }) => {
      const row = this.rowOf(host.id, artifact);
      if (row?.state === "growing") this.forget(row);
    });
    hosts.news.on("changed", (host) => {
      if (!hosts.find(host.id)) void this.giveUp(this.growing(host.id));
    });
    hosts.onSettle(async (host) => {
      // Only those from before the question can be missing in the answer.
      const before = this.growing(host.id);
      const { artifacts: left, recording = [] } = await host.request(
        "artifact.list",
        {},
      );
      for (const one of recording) this.started(host, one);
      for (const artifact of left) this.quietly(host, artifact);
      const known = new Set([
        ...left.map(({ id }) => id),
        ...recording.map(({ artifact }) => artifact),
      ]);
      await this.giveUp(before.filter((row) => !known.has(row.hostArtifactId)));
    });
    this.timer = setInterval(() => void this.pullRecordings(), PULL_MS);
    this.timer.unref();
  }

  private get db() {
    return this.parts.records.db;
  }

  private quietly(host: RemoteHost, artifact: Artifact) {
    this.fetch(host, artifact).catch((error: unknown) => {
      // The next start asks the host again.
      if (this.closed) return;
      log.warn("a file of a machine did not arrive", {
        host: host.id,
        artifact: artifact.id,
        error,
      });
    });
  }

  private rowOf(hostId: string, hostArtifactId: string) {
    return this.db
      .select()
      .from(artifacts)
      .where(
        and(
          eq(artifacts.hostId, hostId),
          eq(artifacts.hostArtifactId, hostArtifactId),
        ),
      )
      .get();
  }

  private growing(hostId?: string): ArtifactRow[] {
    return this.db
      .select()
      .from(artifacts)
      .where(
        and(
          eq(artifacts.state, "growing"),
          hostId === undefined ? undefined : eq(artifacts.hostId, hostId),
        ),
      )
      .all();
  }

  /** A host began a recording, or still makes one. */
  private started(host: RemoteHost, recording: GrowingRecording) {
    const machine = this.parts.records.find(recording.machine);
    if (machine?.hostId !== host.id) return;
    if (!this.rowOf(host.id, recording.artifact)) {
      const row: ArtifactRow = {
        id: newId("a"),
        machineId: machine.id,
        hostId: host.id,
        hostArtifactId: recording.artifact,
        run: recording.run,
        kind: "recording",
        name: "screen.mp4",
        size: 0,
        sha256: "",
        at: host.ourTime(recording.at),
        state: "growing",
        moment: null,
        copyOf: null,
        byId: null,
      };
      this.db.insert(artifacts).values(row).run();
      this.setRecording(machine.id, recording.run, true);
      this.publish(row);
    } else {
      this.setRecording(machine.id, recording.run, true);
    }
  }

  private setRecording(machineId: string, run: number, on: boolean) {
    const { records } = this.parts;
    const machine = records.find(machineId);
    if (!machine || machine.run !== run) return;
    if (records.liveOf(machineId).recording === on) return;
    records.setLive(machineId, { recording: on });
  }

  private publish(row: ArtifactRow) {
    const { records, events } = this.parts;
    const machine = records.find(row.machineId);
    if (!machine) return;
    events.publish(
      "artifact.added",
      this.toKept(row),
      records.audience(machine.testId),
    );
  }

  private toKept(row: ArtifactRow): KeptFile {
    const { records } = this.parts;
    const { id, run, kind, name, size, sha256, at, moment, copyOf } = row;
    let state: KeptFile["state"];
    if (row.state !== "growing") state = row.state;
    else {
      const machine = records.find(row.machineId);
      const running =
        machine?.run === run && records.liveOf(row.machineId).recording;
      state = running ? "recording" : "arriving";
    }
    return {
      id,
      machine: row.machineId,
      run,
      kind,
      name,
      type: types[kind],
      size,
      sha256,
      at,
      state,
      moment,
      copyOf,
      by: records.person(row.byId),
    };
  }

  /** Brings over what is new of every running recording. */
  async pullRecordings() {
    await Promise.all(this.growing().map((row) => this.pull(row)));
  }

  /** Brings over what is new of a running recording. */
  private pull(row: ArtifactRow): Promise<void> {
    const running = this.pulling.get(row.id);
    if (running) return running;
    const host = this.parts.hosts.find(row.hostId);
    const key = `${row.hostId}/${row.hostArtifactId}`;
    if (!host?.settled || this.coming.has(key)) return Promise.resolve();
    const file = this.fileOfRow(row);
    if (!file) return Promise.resolve();
    const pulled = this.inLane(host.id, async () => {
      const progress = { written: row.size };
      try {
        await makeFolder(file);
        await this.assertRoom(0);
        await this.download(host, row.hostArtifactId, file, progress);
      } finally {
        if (progress.written !== row.size && !this.closed) {
          this.db
            .update(artifacts)
            .set({ size: progress.written })
            .where(eq(artifacts.id, row.id))
            .run();
        }
      }
    })
      .catch((error: unknown) => {
        if (!this.closed) {
          log.info("a running recording did not come", { error });
        }
      })
      .finally(() => this.pulling.delete(row.id));
    this.pulling.set(row.id, pulled);
    return pulled;
  }

  /** Brings a file over, unless it is here or on its way. */
  fetch(host: RemoteHost, artifact: Artifact): Promise<KeptFile> {
    const key = `${host.id}/${artifact.id}`;
    const coming = this.coming.get(key);
    if (coming) return coming;
    const here = this.rowOf(host.id, artifact.id);
    if (here && here.state !== "growing") {
      this.dropOn(host, artifact);
      return Promise.resolve(this.toKept(here));
    }
    // The host is done with it, whatever the way here still takes.
    if (here) {
      this.setRecording(here.machineId, here.run, false);
      this.publish(here);
    }
    const fetching = (async () => {
      if (here) await this.pulling.get(here.id);
      return this.inLane(host.id, () => this.bring(host, artifact));
    })().finally(() => this.coming.delete(key));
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
      if (this.closed) throw new Problem("cancelled", "The server stops");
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

  private async assertRoom(size: number) {
    const { bavail, bsize } = await fs.promises.statfs(this.parts.dir);
    if (size > bavail * bsize - SPARE_BYTES) {
      throw new Problem("too_large", "The server has no room for this file");
    }
  }

  private async bring(host: RemoteHost, artifact: Artifact) {
    const { records } = this.parts;
    const machine = records.find(artifact.machine);
    if (machine?.hostId !== host.id) {
      this.dropOn(host, artifact);
      throw new Problem("not_found", "The test of this file was deleted");
    }
    const { kind, name, size, sha256, run } = artifact;
    const began = this.rowOf(host.id, artifact.id);
    await this.assertRoom(size - (began?.size ?? 0));
    const row: ArtifactRow = {
      id: began?.id ?? newId("a"),
      machineId: machine.id,
      hostId: host.id,
      hostArtifactId: artifact.id,
      run,
      kind,
      name,
      size,
      sha256,
      at: host.ourTime(artifact.at),
      state: artifact.incomplete ? "incomplete" : "complete",
      moment: artifact.moment ?? null,
      copyOf: null,
      byId: null,
    };
    const file = this.fileOf(machine.testId, row.id);
    // Closing may have come while it looked for room.
    if (this.closed) throw new Problem("cancelled", "The server stops");
    await makeFolder(file);
    try {
      let whole = false;
      // What was brought while it ran, if it still fits.
      if (began && began.size > HEAD_BYTES && began.size <= size) {
        await this.readHead(host, artifact.id, file);
        await this.download(host, artifact.id, file, {
          written: began.size,
          limit: size,
        });
        whole = (await hashOf(file)) === sha256;
      }
      if (!whole) {
        await fs.promises.rm(file, { force: true });
        const progress = { written: 0, limit: size };
        await this.download(host, artifact.id, file, progress);
        whole = progress.written === size && (await hashOf(file)) === sha256;
      }
      if (!whole) throw new Problem("internal", "The file arrived damaged");
      if (this.closed) throw new Problem("cancelled", "The server stops");
      if (!records.find(machine.id)) {
        throw new Problem("not_found", "The test of this file was deleted");
      }
      this.db
        .insert(artifacts)
        .values(row)
        .onConflictDoUpdate({ target: artifacts.id, set: row })
        .run();
    } catch (error) {
      // The database closes with the server.
      if (this.closed) throw error;
      // What came of a recording stays, it may be all there ever is.
      if (!began || !records.find(machine.id)) {
        await fs.promises.rm(file, { force: true });
      } else {
        this.db
          .update(artifacts)
          .set({ size: await sizeOf(file) })
          .where(eq(artifacts.id, row.id))
          .run();
      }
      throw error;
    }
    this.publish(row);
    this.dropOn(host, artifact);
    return this.toKept(row);
  }

  private async readHead(host: RemoteHost, id: string, file: string) {
    const stream = await this.parts.streams.open(host, {
      kind: "artifact",
      artifact: id,
      offset: 0,
    });
    for await (const part of readFile(stream)) {
      const out = await fs.promises.open(file, "r+");
      try {
        await out.write(part, 0, Math.min(part.length, HEAD_BYTES), 0);
      } finally {
        await out.close();
      }
      break;
    }
  }

  /**
   * Writes the content from `written` on into the file and counts it there. It
   * goes on where it stopped when the connection breaks.
   */
  private async download(
    host: RemoteHost,
    id: string,
    file: string,
    progress: { written: number; limit?: number },
  ) {
    const { limit = MAX_RECORDING } = progress;
    const out = await fs.promises.open(
      file,
      progress.written === 0 ? "w" : "r+",
      0o600,
    );
    try {
      for (let tries = 1; ; tries += 1) {
        try {
          const stream = await this.parts.streams.open(host, {
            kind: "artifact",
            artifact: id,
            offset: progress.written,
          });
          for await (const part of readFile(stream)) {
            if (progress.written + part.length > limit) {
              throw new Problem("too_large", "The file is larger than it said");
            }
            await out.write(part, 0, part.length, progress.written);
            progress.written += part.length;
          }
          // The host deletes its copy after this.
          await out.datasync();
          return;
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
  }

  /** Keeps what there is of recordings that will never be finished. */
  private async giveUp(rows: ArtifactRow[]) {
    for (const row of rows) {
      await this.pulling.get(row.id);
      if (this.coming.has(`${row.hostId}/${row.hostArtifactId}`)) continue;
      const file = this.fileOfRow(row);
      const size = file ? await sizeOf(file) : 0;
      if (!file || size === 0) {
        this.forget(row);
        continue;
      }
      const sha256 = await hashOf(file);
      const change = { state: "incomplete" as const, size, sha256 };
      this.db
        .update(artifacts)
        .set(change)
        .where(and(eq(artifacts.id, row.id), eq(artifacts.state, "growing")))
        .run();
      this.setRecording(row.machineId, row.run, false);
      this.publish({ ...row, ...change });
    }
  }

  private forget(row: ArtifactRow) {
    const file = this.fileOfRow(row);
    this.db.delete(artifacts).where(eq(artifacts.id, row.id)).run();
    if (file) fs.rmSync(file, { force: true });
    this.setRecording(row.machineId, row.run, false);
    this.publish(row);
  }

  private fileOf(testId: string, id: string): string {
    return path.join(this.parts.dir, testId, id);
  }

  private fileOfRow(row: ArtifactRow): string | null {
    const machine = this.parts.records.find(row.machineId);
    return machine ? this.fileOf(machine.testId, row.id) : null;
  }

  /** A file with the test it belongs to and where it is. */
  /** For whoever collects logs over and over to follow them. */
  drop(id: string): void {
    const row = this.db
      .select()
      .from(artifacts)
      .where(eq(artifacts.id, id))
      .get();
    if (row) this.forget(row);
  }

  find(id: string) {
    const row = this.db
      .select()
      .from(artifacts)
      .where(eq(artifacts.id, id))
      .get();
    const machine = row && this.parts.records.find(row.machineId);
    if (!machine) return null;
    const { testId } = machine;
    return { kept: this.toKept(row), testId, path: this.fileOf(testId, id) };
  }

  /** Every file of a test, oldest first, with where it is. */
  filesOf(testId: string): { kept: KeptFile; path: string }[] {
    return this.db
      .select({ row: artifacts })
      .from(artifacts)
      .innerJoin(machines, eq(machines.id, artifacts.machineId))
      .where(eq(machines.testId, testId))
      .orderBy(asc(artifacts.at), asc(artifacts.id))
      .all()
      .map(({ row }) => ({
        kept: this.toKept(row),
        path: this.fileOf(testId, row.id),
      }));
  }

  ofTest(testId: string): KeptFile[] {
    return this.filesOf(testId).map(({ kept }) => kept);
  }

  /** Keeps a picture a person made from a screenshot. The first one stays. */
  async addCopy(
    source: KeptFile,
    testId: string,
    content: Buffer,
    byId: string,
  ): Promise<KeptFile> {
    await this.assertRoom(content.length);
    const id = newId("a");
    const row: ArtifactRow = {
      id,
      machineId: source.machine,
      hostId: NO_HOST,
      hostArtifactId: id,
      run: source.run,
      kind: "screenshot",
      name: "screen-edited.png",
      size: content.length,
      sha256: createHash("sha256").update(content).digest("hex"),
      at: source.at,
      state: "complete",
      moment: null,
      copyOf: source.id,
      byId,
    };
    const file = this.fileOf(testId, id);
    await makeFolder(file);
    await fs.promises.writeFile(file, content, { mode: 0o600, flush: true });
    this.db.insert(artifacts).values(row).run();
    this.publish(row);
    return this.toKept(row);
  }

  /** How many bytes the files of each test take. */
  sizes(): Map<string, number> {
    const rows = this.db
      .select({ testId: machines.testId, bytes: sum(artifacts.size) })
      .from(artifacts)
      .innerJoin(machines, eq(machines.id, artifacts.machineId))
      .groupBy(machines.testId)
      .all();
    return new Map(rows.map((row) => [row.testId, Number(row.bytes)]));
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
    clearInterval(this.timer);
  }
}

async function makeFolder(file: string): Promise<void> {
  await fs.promises.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
}

async function hashOf(file: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const part of fs.createReadStream(file)) hash.update(part);
  return hash.digest("hex");
}

async function sizeOf(file: string): Promise<number> {
  try {
    return (await fs.promises.stat(file)).size;
  } catch {
    return 0;
  }
}
