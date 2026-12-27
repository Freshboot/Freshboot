import { readConfig, version } from "./config.ts";
import { log } from "./log.ts";
import { startServer } from "./server.ts";

const config = readConfig(process.env);
const server = await startServer(config);
log.info("Freshboot is up", {
  version,
  address: `http://${config.bind}:${server.port}`,
});
if (config.dev) log.warn("development mode, everyone is an admin");

let stopping = false;
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    if (stopping) process.exit(1);
    stopping = true;
    void server.close().then(() => process.exit(0));
    // A host that does not answer the goodbye must not hold the exit.
    setTimeout(() => process.exit(0), 3000).unref();
  });
}
