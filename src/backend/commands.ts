import path from "node:path";
import { AuditLog } from "./audit/audit.ts";
import { OneTimeLinks } from "./auth/links.ts";
import type { Config } from "./config.ts";
import { openForCommand } from "./db/database.ts";
import { EventBus } from "./events/bus.ts";
import { Settings } from "./settings/settings.ts";
import { Users } from "./users/users.ts";

const USAGE = `Usage: freshboot-server [command]

Without a command it starts the server.

  list-users             Shows every account
  reset-password <user>  Makes a link to set a new password`;

/**
 * Commands for whoever has a shell on the server, for when nobody can sign in.
 * They work while the server runs. Gives the text to show.
 */
export function runCommand(args: string[], config: Config): string {
  const [command, name, ...rest] = args;
  const known =
    (command === "list-users" && name === undefined) ||
    (command === "reset-password" && name !== undefined && rest.length === 0);
  if (!known) {
    if (command === "help" || command === "--help") return USAGE;
    throw new Error(USAGE);
  }
  const { db, close } = openForCommand(path.join(config.dataDir, "db"));
  try {
    const users = new Users(db, new EventBus());
    if (name === undefined) {
      return users
        .list()
        .map(({ username, role, disabled, lastSignInAt }) =>
          [
            username.padEnd(32),
            role.padEnd(6),
            disabled ? "disabled" : "active  ",
            `last sign in: ${lastSignInAt ?? "never"}`,
          ].join("  "),
        )
        .join("\n");
    }
    const user = users.findByName(name);
    if (!user) throw new Error(`There is no account called ${name}`);
    const { link, expiresAt } = new OneTimeLinks(db, new Settings(db)).reset(
      user.id,
      null,
    );
    new AuditLog(db).write(
      { caller: { kind: "command" }, client: null },
      {
        action: "account.reset_link_created",
        target: { type: "account", id: user.id, name: user.username },
      },
    );
    return [
      link.startsWith("/")
        ? `Open this path on the address of your Freshboot, like http://your-server:8400${link}`
        : `Open ${link}`,
      `It works once, until ${expiresAt}`,
      ...(user.disabled
        ? ["This account is disabled. An admin has to enable it again"]
        : []),
    ].join("\n");
  } finally {
    close();
  }
}
