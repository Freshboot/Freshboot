import http from "node:http";
import type { AddressInfo } from "node:net";
import { findUi, type Config } from "./config.ts";
import { createApp } from "./http/app.ts";
import { readRules } from "./http/authz.ts";
import { allRoutes, allSockets } from "./http/routes.ts";
import { serveSockets } from "./http/sockets.ts";
import { createServices, type Services } from "./services.ts";

export interface RunningServer {
  port: number;
  services: Services;
  close(): Promise<void>;
}

const REQUEST_MS = 60 * 60_000;

export async function startServer(config: Config): Promise<RunningServer> {
  const services = createServices(config);
  const rules = readRules();
  const { gate } = services;
  const server = http.createServer(
    createApp({
      routes: allRoutes(services, rules),
      rules,
      gate,
      ui: config.ui ?? findUi(),
    }),
  );
  // A large file over a slow line takes a while.
  server.requestTimeout = REQUEST_MS;
  const closeSockets = serveSockets(server, allSockets(services), rules, gate);

  // No machine may open before its rules know the addresses of this server.
  await services.rules.refresh();
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  server.once("error", reject);
  server.listen(config.port, config.bind, resolve);
  try {
    await promise;
  } catch (error) {
    services.close();
    throw error;
  }

  return {
    port: (server.address() as AddressInfo).port,
    services,
    close: async () => {
      services.leaveHosts();
      const closed = new Promise<void>((done) => server.close(() => done()));
      // Event streams never end on their own.
      server.closeAllConnections();
      closeSockets();
      await closed;
      services.close();
    },
  };
}
