import { runCommand } from "./commands.ts";
import { readConfig, version, type Config } from "./config.ts";
import { log } from "./log.ts";
import { startServer } from "./server.ts";

async function serve(config: Config) {
  const server = await startServer(config);
  log.info("Freshboot is up", {
    version,
    address: `http://${config.bind}:${server.port}`,
  });
  if (config.dev) log.warn("development mode, everyone is an admin");
  else if (server.services.users.isEmpty()) {
    log.warn(
      "There is no account yet. Whoever opens the page first becomes the admin, so do it now",
    );
  }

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
}

const args = process.argv.slice(2);
try {
  const config = readConfig(process.env);
  if (args.length === 0) await serve(config);
  else console.log(runCommand(args, config));
} catch (error) {
  // These are about the data folder or the settings, so the text is enough.
  console.error((error as Error).message);
  process.exitCode = 1;
}
