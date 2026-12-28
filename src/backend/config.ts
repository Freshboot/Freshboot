import fs from "node:fs";
import path from "node:path";
import { z } from "zod";

/** The repo in development, the dist folder in a build. */
const root = path.resolve(import.meta.dirname, "../..");

/**
 * Where the command line tool may lie: in the image next to the server, in the
 * repo where `npm run build:go -- --all` puts it.
 */
export const downloadFolders = [
  path.join(root, "downloads"),
  path.join(root, "go/bin"),
];

/** Reads a file that lies in the repo root and is copied next to a build. */
export function readRootFile(name: string): string {
  return fs.readFileSync(path.join(root, name), "utf8");
}

export const version = z
  .object({ version: z.string() })
  .parse(JSON.parse(readRootFile("package.json"))).version;

/** Where the built UI is, or null when there is none. */
export function findUi(): string | null {
  return (
    [path.join(root, "ui"), path.join(root, "dist/ui")].find((dir) =>
      fs.existsSync(path.join(dir, "index.html")),
    ) ?? null
  );
}

const Env = z.object({
  /** The start program reads it too. "server" means there is no built in host. */
  FRESHBOOT_MODE: z.string().default("all"),
  /** The image in the command that adds a host. */
  FRESHBOOT_IMAGE: z
    .string()
    .regex(/^[A-Za-z0-9][A-Za-z0-9._/:@-]*$/, "FRESHBOOT_IMAGE is not an image")
    .default(`ghcr.io/freshboot/freshboot:${version}`),
  FRESHBOOT_PORT: z.coerce.number().int().min(0).max(65_535).default(8400),
  FRESHBOOT_BIND: z.string().optional(),
  FRESHBOOT_DATA: z.string().default("/data"),
  /** Addresses and ranges of proxies, with commas between them. */
  FRESHBOOT_TRUST_PROXY: z.string().default(""),
  /** Where GitHub releases are asked for. Another one is for tests. */
  FRESHBOOT_GITHUB_API: z
    .url({ protocol: /^https?$/ })
    .default("https://api.github.com"),
  /** For clips of recordings, the same one the host uses. */
  FRESHBOOT_FFMPEG: z.string().default("ffmpeg"),
  /** Everyone is an admin. Only for development and tests. */
  FRESHBOOT_DEV: z.stringbool().default(false),
});

export interface Config {
  port: number;
  bind: string;
  dataDir: string;
  /** Proxies that may say where a request comes from. */
  trustProxy: string[];
  dev: boolean;
  /** This server runs machines itself. */
  builtinHost: boolean;
  /** The image extra hosts use. */
  image: string;
  githubApi: string;
  /** The ffmpeg program. */
  ffmpeg?: string;
  /** Another folder with the command line tool, for tests. */
  downloads?: string;
  /** Another folder with the UI, for tests. */
  ui?: string;
}

export function readConfig(env: NodeJS.ProcessEnv): Config {
  const read = Env.parse(env);
  return {
    port: read.FRESHBOOT_PORT,
    bind: read.FRESHBOOT_BIND ?? (read.FRESHBOOT_DEV ? "127.0.0.1" : "0.0.0.0"),
    dataDir: path.resolve(read.FRESHBOOT_DATA),
    trustProxy: read.FRESHBOOT_TRUST_PROXY.split(",")
      .map((entry) => entry.trim())
      .filter(Boolean),
    dev: read.FRESHBOOT_DEV,
    builtinHost: read.FRESHBOOT_MODE !== "server",
    image: read.FRESHBOOT_IMAGE,
    githubApi: read.FRESHBOOT_GITHUB_API.replace(/\/+$/, ""),
    ffmpeg: read.FRESHBOOT_FFMPEG,
  };
}
