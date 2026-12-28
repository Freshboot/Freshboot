import fs from "node:fs";
import path from "node:path";
import {
  CHUNK_BYTES,
  type AppUpload,
  type Build,
} from "../../src/types/apps.ts";
import { client } from "../lib/client.ts";

/** Gives an app to the server, once for everything that needs it. */
export function giver(url: string, headers: Record<string, string>) {
  const api = client(url, headers);
  const builds = new Map<string, Promise<string>>();

  return function addBuild(file: string): Promise<string> {
    const add = async () => {
      const content = await fs.openAsBlob(file);
      const { id } = await api.call<AppUpload>("POST", "/app-uploads", {
        name: path.basename(file),
        size: content.size,
      });
      for (let at = 0; at < content.size; at += CHUNK_BYTES) {
        const response = await fetch(
          `${url}/api/v1/app-uploads/${id}?offset=${at}`,
          {
            method: "PUT",
            headers: { ...headers, "Content-Type": "application/octet-stream" },
            body: content.slice(at, at + CHUNK_BYTES),
          },
        );
        if (!response.ok) throw new Error(await response.text());
      }
      const build = await api.call<Build>("POST", "/builds", { uploads: [id] });
      return build.id;
    };
    const adding = builds.get(file) ?? add();
    builds.set(file, adding);
    return adding;
  };
}
