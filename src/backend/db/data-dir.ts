import fs from "node:fs";
import path from "node:path";

/**
 * The server's folders under /data. ARCHITECTURE.md says what is in each. In the
 * container the server can't make them itself, so a new one also has to be in
 * serverFolders in go/cmd/freshboot-start/rights.go.
 */
export interface DataDirs {
  db: string;
  apps: string;
  results: string;
  uploads: string;
  keys: string;
}

/** Makes the folders that are missing. Only this user can read them. */
export function openDataDir(root: string): DataDirs {
  const dirs = {
    db: path.join(root, "db"),
    apps: path.join(root, "apps"),
    results: path.join(root, "results"),
    uploads: path.join(root, "uploads"),
    keys: path.join(root, "keys"),
  };
  for (const dir of Object.values(dirs)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  return dirs;
}
