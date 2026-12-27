/** Settings an admin can change while the server runs. */
import { z } from "zod";
import { NetworkAllow } from "./network.ts";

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
    .nullable(),
  /** A session nobody used for this long ends. */
  "sessions.idleDays": z.int().min(1).max(365),
  /** A session ends after this long in any case. */
  "sessions.maxDays": z.int().min(1).max(365),
  /** Machines one person can have open. More wait in the queue. */
  "machines.perPerson": z.int().min(1).max(1000),
  /** Machines everyone together can have open. */
  "machines.total": z.int().min(1).max(10_000),
  /** The longest time a machine stays open without somebody extending it. */
  "machines.maxMinutes": z.int().min(1).max(43_200),
  /** A machine nobody uses for this long is closed. */
  "machines.idleMinutes": z.int().min(1).max(43_200),
  /** What machines may reach when a test does not say it. */
  "network.mode": z.enum(["internet", "off"]),
  /** Private addresses every machine may reach. */
  "network.allow": z.array(NetworkAllow).max(200),
  /**
   * Addresses no machine may reach, on top of private ones and those the
   * server finds itself. A server under Docker can't see the public address of
   * its computer, for example.
   */
  "network.block": z.array(z.string().max(64)).max(200),
  /** The largest file a build can have, uploaded or downloaded. */
  "apps.maxFileMb": z.int().min(1).max(102_400),
  /** Room for the files of all builds together. */
  "apps.maxStorageGb": z.int().min(1).max(102_400),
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
});
export type Settings = z.output<typeof Settings>;

export const defaultSettings: Settings = {
  "server.publicUrl": null,
  "sessions.idleDays": 7,
  "sessions.maxDays": 30,
  "machines.perPerson": 10,
  "machines.total": 50,
  "machines.maxMinutes": 120,
  "machines.idleMinutes": 20,
  "network.mode": "internet",
  "network.allow": [],
  "network.block": [],
  "apps.maxFileMb": 4096,
  "apps.maxStorageGb": 50,
  "links.allow": [],
  "systems.monthlyUpdates": false,
  "results.record": true,
  "results.keepDays": 30,
  "results.maxStorageGb": 50,
  "sharing.guests": true,
  "sharing.freshForAnyone": false,
  "sharing.maxDays": 30,
};

export const SettingsChange = z.strictObject(Settings.partial().shape);
export type SettingsChange = z.output<typeof SettingsChange>;
