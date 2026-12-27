import path from "node:path";
import type { Config } from "./config.ts";
import { openDataDir, type DataDirs } from "./db/data-dir.ts";
import { EventBus } from "./events/bus.ts";
import { HostRegistry } from "./hosts/registry.ts";
import { HostStreams } from "./hosts/streams.ts";
import { openHostToken } from "./hosts/token.ts";

/** Everything routes and sockets work with. There is one per server. */
export interface Services {
  config: Config;
  dirs: DataDirs;
  events: EventBus;
  hosts: HostRegistry;
  streams: HostStreams;
  /** Of the built in host. */
  hostToken: string;
}

export function createServices(config: Config): Services {
  const dirs = openDataDir(config.dataDir);
  const events = new EventBus();
  return {
    config,
    dirs,
    events,
    hosts: new HostRegistry(events),
    streams: new HostStreams(),
    hostToken: openHostToken(path.join(dirs.keys, "host-token")),
  };
}
