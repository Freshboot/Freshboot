import path from "node:path";
import { AuditLog } from "./audit/audit.ts";
import { MainGate, type Gate } from "./auth/gate.ts";
import { ApiKeys } from "./auth/keys.ts";
import { OneTimeLinks } from "./auth/links.ts";
import { Sessions } from "./auth/sessions.ts";
import { SignInDesk } from "./auth/sign-in.ts";
import type { Config } from "./config.ts";
import { openSecretFile } from "./crypto/tokens.ts";
import { Vault } from "./crypto/vault.ts";
import { openDataDir, type DataDirs } from "./db/data-dir.ts";
import { openDatabase, type Db } from "./db/database.ts";
import { EventBus } from "./events/bus.ts";
import { HostRegistry } from "./hosts/registry.ts";
import { HostStreams } from "./hosts/streams.ts";
import { AddressList } from "./http/addresses.ts";
import { Settings } from "./settings/settings.ts";
import { Users } from "./users/users.ts";

/** Everything routes and sockets work with. There is one per server. */
export interface Services {
  config: Config;
  dirs: DataDirs;
  db: Db;
  /** Seals secrets before they go into the database. */
  vault: Vault;
  settings: Settings;
  audit: AuditLog;
  events: EventBus;
  users: Users;
  sessions: Sessions;
  keys: ApiKeys;
  links: OneTimeLinks;
  desk: SignInDesk;
  gate: Gate;
  hosts: HostRegistry;
  streams: HostStreams;
  /** Of the built in host. */
  hostToken: string;
  close(): void;
}

const CLEAN_MS = 60 * 60_000;

/** Whoever is not signed in is this admin in development mode. */
function openDevUser(users: Users): string {
  const username = "dev";
  const user =
    users.findByName(username) ??
    users.create({ username, email: null, role: "admin", passwordHash: null });
  return user.id;
}

export function createServices(config: Config): Services {
  const proxies = new AddressList(config.trustProxy);
  const dirs = openDataDir(config.dataDir);
  const hostToken = openSecretFile(path.join(dirs.keys, "host-token"));
  const vault = new Vault(openSecretFile(path.join(dirs.keys, "vault-key")));
  const { db, close } = openDatabase(dirs.db);
  const settings = new Settings(db);
  const audit = new AuditLog(db);
  const events = new EventBus();
  const users = new Users(db, events);
  const lookAgain = () => gate.lookAgain();
  const sessions = new Sessions(db, settings, lookAgain);
  const keys = new ApiKeys(db, lookAgain);
  const links = new OneTimeLinks(db, settings);
  const gate = new MainGate({
    hostToken,
    proxies,
    settings,
    users,
    sessions,
    keys,
    devUserId: config.dev ? openDevUser(users) : null,
  });

  const clean = () => {
    sessions.clean();
    links.clean();
  };
  clean();
  const cleaning = setInterval(clean, CLEAN_MS).unref();

  return {
    config,
    dirs,
    db,
    vault,
    settings,
    audit,
    events,
    users,
    sessions,
    keys,
    links,
    desk: new SignInDesk({ db, users, sessions, links, audit }),
    gate,
    hosts: new HostRegistry(events),
    streams: new HostStreams(),
    hostToken,
    close() {
      clearInterval(cleaning);
      gate.close();
      close();
    },
  };
}
