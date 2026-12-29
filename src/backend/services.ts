import path from "node:path";
import { Apps } from "./apps/apps.ts";
import { Builds } from "./apps/builds.ts";
import { Downloads } from "./server-info/downloads.ts";
import { Opening } from "./apps/opening.ts";
import { Outcomes } from "./apps/outcomes.ts";
import { expireBuilds } from "./apps/expire.ts";
import { AppStore } from "./apps/store.ts";
import { AppUploads } from "./apps/uploads.ts";
import { AuditLog } from "./audit/audit.ts";
import { MainGate, type Gate } from "./auth/gate.ts";
import { ApiKeys } from "./auth/keys.ts";
import { ToolLogins } from "./auth/tool-logins.ts";
import { OneTimeLinks } from "./auth/links.ts";
import { SecondSteps } from "./auth/second-step.ts";
import { DAY_MS, Sessions } from "./auth/sessions.ts";
import { SignInDesk } from "./auth/sign-in.ts";
import { downloadFolders, type Config } from "./config.ts";
import { openSecretFile } from "./crypto/tokens.ts";
import { Vault } from "./crypto/vault.ts";
import { openDataDir, type DataDirs } from "./db/data-dir.ts";
import { openDatabase, type Db } from "./db/database.ts";
import { EventBus } from "./events/bus.ts";
import { HostFiles } from "./files/host-files.ts";
import { Uploads } from "./files/uploads.ts";
import { Follows } from "./follow/follows.ts";
import { Notifier } from "./follow/notify.ts";
import { Licenses } from "./hosts/licenses.ts";
import { HostJoins } from "./hosts/joins.ts";
import { HostRegistry } from "./hosts/registry.ts";
import { HostSessions } from "./hosts/sessions.ts";
import { HostStreams } from "./hosts/streams.ts";
import { Systems } from "./hosts/systems.ts";
import { SystemUpdates } from "./hosts/updates.ts";
import { AddressList } from "./http/addresses.ts";
import { Connections } from "./machines/connections.ts";
import { Machines } from "./machines/machines.ts";
import { NetworkRules } from "./machines/network.ts";
import { Operations } from "./machines/operations.ts";
import { Metrics } from "./metrics/metrics.ts";
import { Queue } from "./machines/queue.ts";
import { Records } from "./machines/records.ts";
import { Screens } from "./machines/screens.ts";
import { Tests } from "./machines/tests.ts";
import { Artifacts } from "./results/artifacts.ts";
import { Cleanup } from "./results/cleanup.ts";
import { SingleSignOn } from "./sso/sso.ts";
import { Shares } from "./share/shares.ts";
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
  downloads: Downloads;
  toolLogins: ToolLogins;
  links: OneTimeLinks;
  desk: SignInDesk;
  secondSteps: SecondSteps;
  sso: SingleSignOn;
  gate: Gate;
  hosts: HostRegistry;
  joins: HostJoins;
  hostSessions: HostSessions;
  streams: HostStreams;
  systems: Systems;
  licenses: Licenses;
  rules: NetworkRules;
  records: Records;
  machines: Machines;
  connections: Connections;
  queue: Queue;
  tests: Tests;
  artifacts: Artifacts;
  cleanup: Cleanup;
  operations: Operations;
  screens: Screens;
  shares: Shares;
  hostFiles: HostFiles;
  uploads: Uploads;
  apps: Apps;
  builds: Builds;
  opening: Opening;
  outcomes: Outcomes;
  appStore: AppStore;
  appUploads: AppUploads;
  follows: Follows;
  notify: Notifier;
  metrics: Metrics;
  /** Of the built in host. */
  hostToken: string;
  /**
   * Lets go of the hosts. Machines and what runs on them go on, and the next
   * start picks them up.
   */
  leaveHosts(): void;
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
  const hosts = new HostRegistry(db, events, config);
  const joins = new HostJoins(db, hosts);
  const hostSessions = new HostSessions(hosts);
  const gate = new MainGate({
    hostToken,
    hosts,
    hostSessions,
    proxies,
    settings,
    users,
    sessions,
    keys,
    shares: () => shares,
    devUserId: config.dev ? openDevUser(users) : null,
  });

  const streams = new HostStreams();
  const systems = new Systems(hosts, events);
  const licenses = new Licenses(db);
  const updates = new SystemUpdates(hosts, settings);
  const rules = new NetworkRules(settings, hosts);
  const records = new Records({ db, events, hosts, users });
  const machines = new Machines({ records, hosts, settings, rules });
  const connections = new Connections({ records, hosts, events });
  const metrics = new Metrics({ db, hosts, records });
  const queue = new Queue({ records, machines, hosts, settings, users });
  const appStore = new AppStore(dirs.apps, db, settings);
  const appUploads = new AppUploads(db, appStore);
  const apps = new Apps({ db, records, systems, events, store: appStore });
  const builds = new Builds({
    db,
    apps,
    store: appStore,
    uploads: appUploads,
    settings,
    network: rules,
    vault,
    githubApi: config.githubApi,
  });
  builds.fetching.resume();
  const tests = new Tests({
    hosts,
    apps,
    builds,
    records,
    machines,
    queue,
    systems,
    settings,
    events,
  });
  const artifacts = new Artifacts({
    dir: dirs.results,
    records,
    hosts,
    streams,
    events,
  });
  const cleanup = new Cleanup({
    dir: dirs.results,
    records,
    tests,
    artifacts,
    settings,
    audit,
  });
  cleanup.run();
  const operations = new Operations({
    records,
    machines,
    hosts,
    events,
    artifacts,
  });
  const shares = new Shares({
    db,
    settings,
    users,
    sessions,
    apps,
    systems,
    records,
    tests,
    artifacts,
    ended: lookAgain,
  });
  const clean = () => {
    sessions.clean();
    links.clean();
    joins.clean();
    shares.clean();
    const keepDays = settings.get("audit.keepDays");
    if (keepDays !== null) audit.trim(new Date(Date.now() - keepDays * DAY_MS));
    expireBuilds({ apps, settings, audit });
  };
  clean();
  const cleaning = setInterval(clean, CLEAN_MS).unref();
  const screens = new Screens({ records, machines, streams, shares });
  const hostFiles = new HostFiles();
  const opening = new Opening({
    hosts,
    records,
    operations,
    apps,
    store: appStore,
    hostFiles,
    machines,
  });
  const outcomes = new Outcomes({ records, operations, opening });
  const uploads = new Uploads(dirs.uploads);
  const notify = new Notifier({
    db,
    apps,
    vault,
    settings,
    network: rules,
    events,
  });
  systems.news.on("built", (system, host) => notify.systemBuilt(system, host));
  const follows = new Follows({
    db,
    vault,
    apps,
    builds,
    tests,
    records,
    operations,
    systems,
    settings,
    users,
    notify,
  });

  machines.endForgotten();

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
    toolLogins: new ToolLogins(),
    downloads: new Downloads(
      config.downloads === undefined ? downloadFolders : [config.downloads],
    ),
    links,
    desk: new SignInDesk({ db, settings, users, sessions, links, audit }),
    secondSteps: new SecondSteps({ db, users, vault, settings, audit }),
    sso: new SingleSignOn({
      db,
      users,
      vault,
      settings,
      audit,
      changed: lookAgain,
    }),
    gate,
    hosts,
    joins,
    hostSessions,
    streams,
    systems,
    licenses,
    rules,
    records,
    machines,
    connections,
    queue,
    tests,
    artifacts,
    cleanup,
    operations,
    opening,
    outcomes,
    screens,
    shares,
    hostFiles,
    uploads,
    apps,
    builds,
    appStore,
    appUploads,
    follows,
    notify,
    metrics,
    hostToken,
    leaveHosts() {
      follows.close();
      builds.fetching.close();
      opening.close();
      outcomes.close();
      queue.close();
      screens.close();
      operations.close();
      connections.close();
      cleanup.close();
      artifacts.close();
      hosts.close();
    },
    close() {
      clearInterval(cleaning);
      updates.close();
      rules.close();
      uploads.close();
      follows.close();
      notify.close();
      builds.fetching.close();
      appUploads.close();
      gate.close();
      close();
    },
  };
}
