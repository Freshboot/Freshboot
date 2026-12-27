import fs from "node:fs";
import path from "node:path";
import { count, isNull } from "drizzle-orm";
import { BUILTIN_HOST, type Host } from "../../types/api.ts";
import type { ServerInfo } from "../../types/server-info.ts";
import { apps } from "../apps/tables.ts";
import { version } from "../config.ts";
import { recentProblems } from "../log.ts";
import { machines, tests } from "../machines/tables.ts";
import type { Services } from "../services.ts";
import { ssoProviders } from "../sso/tables.ts";
import { scrubber } from "./scrub.ts";

const startedAt = () =>
  new Date(Date.now() - process.uptime() * 1000).toISOString();

/** What the files right in a folder take, and those one folder down. */
async function sizeOf(dir: string): Promise<number> {
  let total = 0;
  const entries = await fs.promises.readdir(dir, {
    recursive: true,
    withFileTypes: true,
  });
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    // It can be gone by now.
    const stat = await fs.promises
      .stat(path.join(entry.parentPath, entry.name))
      .catch(() => null);
    total += stat?.size ?? 0;
  }
  return total;
}

export async function serverInfo(services: Services): Promise<ServerInfo> {
  const { appStore, artifacts, config, dirs, hosts } = services;
  const { bavail, blocks, bsize } = await fs.promises.statfs(config.dataDir);
  const results = [...artifacts.sizes().values()];
  const systems = hosts.find(BUILTIN_HOST)?.toJSON().systems ?? [];
  const bytes = {
    database: await sizeOf(dirs.db),
    apps: appStore.usedBytes(),
    results: results.reduce((all, size) => all + size, 0),
    uploads: await sizeOf(dirs.uploads),
    systems:
      systems.reduce((all, { diskMb }) => all + (diskMb ?? 0), 0) * 1024 ** 2,
  };
  return {
    version,
    startedAt: startedAt(),
    disk: { freeBytes: bavail * bsize, totalBytes: blocks * bsize },
    uses: (Object.keys(bytes) as (keyof typeof bytes)[]).map((kind) => ({
      kind,
      bytes: bytes[kind],
    })),
  };
}

type Scrub = (text: string) => string;

/** Picks what helps, so a new field is never in the file by accident. */
function hostFacts(host: Host, number: number, scrub: Scrub) {
  const { facts, health } = host;
  return {
    host: number,
    builtin: host.id === BUILTIN_HOST,
    state: host.state,
    enabled: host.enabled,
    protocol: host.protocol,
    updateNeeded: host.update?.needed ?? false,
    facts: facts && {
      version: scrub(facts.version),
      arch: facts.arch,
      cpu: { model: scrub(facts.cpu.model), cores: facts.cpu.cores },
      memoryMb: facts.memoryMb,
      diskMb: facts.diskMb,
      diskFreeMb: facts.diskFreeMb,
      kvm: { ok: facts.kvm.ok, message: scrub(facts.kvm.message) },
      capabilities: facts.capabilities,
      checks: facts.checks.map(({ id, status, message }) => ({
        id,
        status,
        message: scrub(message),
      })),
      fake: facts.fake,
    },
    health: health && {
      memoryFreeMb: health.memoryFreeMb,
      diskFreeMb: health.diskFreeMb,
      cpuPercent: health.cpuPercent,
      machines: health.machines,
      problem: health.problem === undefined ? null : scrub(health.problem),
    },
    systems: host.systems
      .filter(({ state, error }) => state !== "not_built" || error)
      .map(({ id, state, error, builtAt, build }) => ({
        id,
        state,
        builtAt: builtAt ?? null,
        step: build?.step ?? null,
        error: error && { code: error.code, message: scrub(error.message) },
      })),
  };
}

/** A file somebody can add to a public issue. */
export async function diagnostics(services: Services) {
  const { audit, config, db, hosts, settings, users } = services;
  const people = users.list();
  const all = hosts.list().map((host) => host.toJSON());
  const named = (table: typeof apps | typeof tests | typeof ssoProviders) =>
    db
      .select({ name: table.name })
      .from(table)
      .all()
      .map(({ name }) => name);
  const publicUrl = settings.get("server.publicUrl");
  const scrub = scrubber([
    ...people.flatMap(({ username, email }) => [username, email ?? ""]),
    ...all.flatMap(({ name, facts }) => [name, facts?.hostname ?? ""]),
    ...named(apps),
    ...named(tests),
    ...named(ssoProviders),
    ...(publicUrl === null ? [] : [new URL(publicUrl).hostname]),
  ]);
  const { startedAt: since, disk, uses } = await serverInfo(services);
  const open = db
    .select({ n: count() })
    .from(machines)
    .where(isNull(machines.endedAt))
    .get();
  const { ok, checked } = audit.check();
  return {
    about:
      "Diagnostics of a Freshboot server. Names, addresses and secrets are taken out.",
    madeAt: new Date().toISOString(),
    versions: {
      freshboot: version,
      node: process.version,
      ...Object.fromEntries(
        Object.entries(
          db.get<{ sqlite: string }>("SELECT sqlite_version() AS sqlite"),
        ),
      ),
    },
    server: {
      startedAt: since,
      platform: process.platform,
      arch: process.arch,
      memoryMb: Math.round(process.memoryUsage().rss / 1024 ** 2),
      development: config.dev,
      builtinHost: config.builtinHost,
      behindProxy: config.trustProxy.length > 0,
      disk,
      uses,
    },
    counts: {
      accounts: people.length,
      apps: named(apps).length,
      tests: named(tests).length,
      openMachines: open?.n ?? 0,
    },
    // Text and lists are what people typed, so only their number is told.
    settings: Object.fromEntries(
      Object.entries(settings.all()).map(([name, value]) => [
        name,
        Array.isArray(value)
          ? { entries: value.length }
          : typeof value === "string" && name !== "network.mode"
            ? "set"
            : value,
      ]),
    ),
    auditLog: { ok, checked },
    hosts: all.map((host, at) => hostFacts(host, at + 1, scrub)),
    problems: recentProblems().map(({ at, level, text }) => ({
      at,
      level,
      text: scrub(text),
    })),
  };
}
