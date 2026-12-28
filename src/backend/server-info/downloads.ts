/**
 * The command line tool as this server offers it, so a person or a build gets
 * the version that fits without leaving their own server.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Download } from "../../types/server-info.ts";

const NAME = /^freshboot-(linux|darwin|windows)-(amd64|arm64)(\.exe)?$/;

export class Downloads {
  private readonly folders: string[];
  private found: Download[] | null = null;

  /** The first folder that has a tool in it counts. */
  constructor(folders: string[]) {
    this.folders = folders;
  }

  private get folder(): string | undefined {
    return this.folders.find(
      (dir) =>
        fs.existsSync(dir) && fs.readdirSync(dir).some((n) => NAME.test(n)),
    );
  }

  /** Read once, the files come with the server and don't change. */
  list(): Download[] {
    if (this.found) return this.found;
    const { folder } = this;
    if (folder === undefined) return [];
    this.found = fs
      .readdirSync(folder)
      .sort()
      .flatMap((name) => {
        const [match, os, arch] = NAME.exec(name) ?? [];
        if (!match) return [];
        const content = fs.readFileSync(path.join(folder, name));
        return {
          id: name,
          os: os as Download["os"],
          arch: arch as Download["arch"],
          size: content.length,
          sha256: createHash("sha256").update(content).digest("hex"),
        };
      });
    return this.found;
  }

  /** Only a name from the list gives a path. */
  pathOf(id: string): string | undefined {
    const { folder } = this;
    const known = this.list().some((file) => file.id === id);
    return known && folder !== undefined ? path.join(folder, id) : undefined;
  }
}
