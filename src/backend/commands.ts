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
  reset-password <user>  Makes a link to set a new password
  reset-codes <user>     Turns off the two step codes of an account
  allow-passwords        Lets people sign in with a password again`;

const withUser = ["reset-password", "reset-codes"];
const alone = ["list-users", "allow-passwords"];

/**
 * Commands for whoever has a shell on the server, for when nobody can sign in.
 * They work while the server runs. Gives the text to show.
 */
export function runCommand(args: string[], config: Config): string {
  const [command, name, ...rest] = args;
  const known =
    command !== undefined &&
    (name === undefined
      ? alone.includes(command)
      : withUser.includes(command) && rest.length === 0);
  if (!known) {
    if (command === "help" || command === "--help") return USAGE;
    throw new Error(USAGE);
  }
  const { db, close } = openForCommand(path.join(config.dataDir, "db"));
  try {
    const users = new Users(db, new EventBus());
    const settings = new Settings(db);
    const audit = new AuditLog(db);
    const actor = { caller: { kind: "command" }, client: null } as const;
    if (command === "allow-passwords") {
      const change = { "auth.passwords": true };
      settings.change(change);
      audit.write(actor, { action: "settings.changed", details: change });
      return "People can sign in with a password again";
    }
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
    const target = { type: "account", id: user.id, name: user.username };
    if (command === "reset-codes") {
      users.setSecondStep(user.id, null);
      audit.write(actor, { action: "account.second_step_reset", target });
      return `${user.username} can sign in without a code now`;
    }
    const { link, expiresAt } = new OneTimeLinks(db, settings).reset(
      user.id,
      null,
    );
    audit.write(actor, { action: "account.reset_link_created", target });
    return [
      link.startsWith("/")
        ? `Open this path on the address of your Freshboot, like http://your-server:8400${link}`
        : `Open ${link}`,
      `It works once, until ${expiresAt}`,
      ...(user.secondStep === null
        ? []
        : [
            `Signing in still needs a code. Without one run: reset-codes ${user.username}`,
          ]),
      ...(settings.get("auth.passwords")
        ? []
        : ["Passwords are off. To turn them on run: allow-passwords"]),
      ...(user.disabled
        ? ["This account is disabled. An admin has to enable it again"]
        : []),
    ].join("\n");
  } finally {
    close();
  }
}
