import { client } from "../lib/client.ts";

/** Gives an app to the server, once for everything that needs it. */
export function giver(url: string, headers: Record<string, string>) {
  const api = client(url, headers);
  const builds = new Map<string, Promise<string>>();

  return function addBuild(file: string): Promise<string> {
    const adding =
      builds.get(file) ?? api.addBuild(file).then((build) => build.id);
    builds.set(file, adding);
    return adding;
  };
}
