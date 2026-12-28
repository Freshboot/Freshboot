/** Settings an admin can change while the server runs. */
import { z } from "zod";
import { Role } from "./accounts.ts";
import { AllowEntry } from "./network.ts";

/**
 * Every setting with its type. A new one needs a line here and one in
 * defaultSettings. Secrets don't belong here, the audit log shows values.
 */
export const Settings = z.object({
  /** Where people open Freshboot, like https://freshboot.example.com */
  "server.publicUrl": z
    .url({ protocol: /^https?$/ })
    .max(300)
    .transform((url) => new URL(url).origin)
    /* Says what comes out, so the API description knows it is text. */
    .pipe(z.string())
    .nullable(),
  /** A session nobody used for this long ends. */
  "sessions.idleDays": z.int().min(1).max(365),
  /** A session ends after this long in any case. */
  "sessions.maxDays": z.int().min(1).max(365),
  /** People can sign in with a password. Off leaves only single sign on. */
  "auth.passwords": z.boolean(),
  /** Roles that need a second step to sign in. */
  "auth.codeRoles": z.array(Role).max(3),
  /** Asks for the second step after single sign on too. */
  "auth.codeAfterSso": z.boolean(),
  /** Machines one person can have open. More wait in the queue. */
  "machines.perPerson": z.int().min(1).max(1000),
  /** Machines everyone together can have open. */
  "machines.total": z.int().min(1).max(10_000),
  /** The longest time a machine stays open without somebody extending it. */
  "machines.maxMinutes": z.int().min(1).max(43_200),
  /** A machine nobody uses for this long is closed. */
  "machines.idleMinutes": z.int().min(1).max(43_200),
  /**
   * The same for machines opened with an API key, like by an AI agent, when it
   * is less. So they don't stay when the script or agent is gone.
   */
  "machines.keyIdleMinutes": z.int().min(1).max(43_200),
  /** The same for people who are no admins, when it is less. */
  "members.perPerson": z.int().min(1).max(1000).nullable(),
  "members.maxMinutes": z.int().min(1).max(43_200).nullable(),
  /** The most memory one of their machines can have. */
  "members.maxMemoryMb": z.int().min(128).max(1_048_576).nullable(),
  /** They can open Windows. */
  "members.windows": z.boolean(),
  /** They can add apps from links, which the server downloads. */
  "members.links": z.boolean(),
  /** They can share with people who have no account. */
  "members.shareOutside": z.boolean(),
  /** What machines may reach when a test does not say it. */
  "network.mode": z.enum(["internet", "off"]),
  /** Private addresses that machines may reach. */
  "network.allow": z.array(AllowEntry).max(200),
  /**
   * Addresses no machine may reach, on top of private ones and those the
   * server finds itself. A server under Docker can't see the public address of
   * its computer, for example.
   */
  "network.block": z.array(z.string().max(253)).max(200),
  /** The largest file a build can have, uploaded or downloaded. */
  "apps.maxFileMb": z.int().min(1).max(102_400),
  /** Room for the files of all builds together. */
  "apps.maxStorageGb": z.int().min(1).max(102_400),
  /** How long builds of a pull request stay after the last push to it. */
  "apps.pullRequestDays": z.int().min(1).max(3650),
  /**
   * Private addresses and ranges the server may fetch links from, like an own
   * Gitea.
   * Machines don't get to them by this.
   */
  "links.allow": z.array(z.string().max(64)).max(200),
  /** Updates the packages of every system once it is a month old. */
  "systems.monthlyUpdates": z.boolean(),
  /** Off records no screen at all, whatever a test asks. */
  "results.record": z.boolean(),
  /** Tests that are not pinned are removed this long after they ended. */
  "results.keepDays": z.int().min(1).max(3650),
  /** Room for screenshots, recordings and logs together. */
  "results.maxStorageGb": z.int().min(1).max(102_400),
  /** People without an account can open links that others share. */
  "sharing.guests": z.boolean(),
  /**
   * People can make links that open new machines for anyone, also without an
   * account.
   */
  "sharing.freshForAnyone": z.boolean(),
  /** No shared link works longer than this. */
  "sharing.maxDays": z.int().min(1).max(3650),
  /** Older entries of the audit log are removed. Null keeps them all. */
  "audit.keepDays": z.int().min(30).max(3650).nullable(),
});
export type Settings = z.output<typeof Settings>;

export const defaultSettings: Settings = {
  "server.publicUrl": null,
  "sessions.idleDays": 7,
  "sessions.maxDays": 30,
  "auth.passwords": true,
  "auth.codeRoles": [],
  "auth.codeAfterSso": false,
  "machines.perPerson": 10,
  "machines.total": 50,
  "machines.maxMinutes": 120,
  "machines.idleMinutes": 20,
  "machines.keyIdleMinutes": 10,
  "members.perPerson": null,
  "members.maxMinutes": null,
  "members.maxMemoryMb": null,
  "members.windows": true,
  "members.links": true,
  "members.shareOutside": true,
  "network.mode": "internet",
  "network.allow": [],
  "network.block": [],
  "apps.maxFileMb": 4096,
  "apps.maxStorageGb": 50,
  "apps.pullRequestDays": 14,
  "links.allow": [],
  "systems.monthlyUpdates": false,
  "results.record": true,
  "results.keepDays": 30,
  "results.maxStorageGb": 50,
  "sharing.guests": true,
  "sharing.freshForAnyone": false,
  "sharing.maxDays": 30,
  "audit.keepDays": 365,
};

export const SettingsChange = z.strictObject(Settings.partial().shape);
export type SettingsChange = z.output<typeof SettingsChange>;
