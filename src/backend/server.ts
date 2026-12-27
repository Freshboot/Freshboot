import http from "node:http";
import type { AddressInfo } from "node:net";
import { createIdentify } from "./auth/identify.ts";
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

export async function startServer(config: Config): Promise<RunningServer> {
  const services = createServices(config);
  const rules = readRules();
  const identify = createIdentify({
    hostToken: services.hostToken,
    dev: config.dev,
  });
  const server = http.createServer(
    createApp({
      routes: allRoutes(services, rules),
      rules,
      identify,
      ui: findUi(),
    }),
  );
  const closeSockets = serveSockets(
    server,
    allSockets(services),
    rules,
    identify,
  );

  const { promise, resolve, reject } = Promise.withResolvers<void>();
  server.once("error", reject);
  server.listen(config.port, config.bind, resolve);
  await promise;

  return {
    port: (server.address() as AddressInfo).port,
    services,
    close: () => {
      services.hosts.close();
      const closed = new Promise<void>((done) => server.close(() => done()));
      // Event streams never end on their own.
      server.closeAllConnections();
      closeSockets();
      return closed;
    },
  };
}
