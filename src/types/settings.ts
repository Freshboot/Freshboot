/** Settings an admin can change while the server runs. */
import { z } from "zod";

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
});
export type Settings = z.output<typeof Settings>;

export const defaultSettings: Settings = {
  "server.publicUrl": null,
  "sessions.idleDays": 7,
  "sessions.maxDays": 30,
};

export const SettingsChange = z.strictObject(Settings.partial().shape);
export type SettingsChange = z.output<typeof SettingsChange>;
