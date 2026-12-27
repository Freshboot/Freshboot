import { useTranslation } from "react-i18next";
import { useLoad } from "@/data/use-load";
import { ask } from "@/lib/api";
import { attempt } from "@/settings/save";
import { Settings, type SettingsChange } from "@/types/settings";

/** The settings of one kind, with null for those that can be empty. */
export type KeyOf<T> = {
  [K in keyof Settings]: Settings[K] extends T ? K : never;
}[keyof Settings];

export type Save = (change: SettingsChange) => Promise<boolean>;

/** The server's settings and a way to change some of them. */
export function useSettings() {
  const { t } = useTranslation();
  const { data, error, reload } = useLoad("/settings", Settings, [
    "settings.changed",
  ]);
  const save: Save = async (change) => {
    const done = await attempt(t, () =>
      ask("PATCH", "/settings", change, Settings),
    );
    reload();
    return done;
  };
  return { settings: data, error, save };
}
