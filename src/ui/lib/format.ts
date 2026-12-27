import i18n from "i18next";

/** A time of day in the app's language, like "2:05:09 PM". */
export function formatTime(value: Date | string | number): string {
  return new Intl.DateTimeFormat(i18n.language, { timeStyle: "medium" }).format(
    new Date(value),
  );
}
